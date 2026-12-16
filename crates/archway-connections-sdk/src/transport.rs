use crate::{Error, MAX_RESPONSE_BYTES};
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::time::{Duration, Instant};

/// A frozen batch and its authenticated destination. Handle the key as a secret.
pub struct BatchRequest<'a> {
    pub endpoint: &'a str,
    pub write_key: &'a str,
    pub body: &'a [u8],
    pub timeout: Duration,
}

pub struct BatchResponse {
    pub status: u16,
    pub retry_after: Option<String>,
    pub body: Vec<u8>,
}

/// Transport failures are deliberately body-free and credential-free.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TransportError {
    Transient,
    Permanent,
}

pub trait Transport: Send + 'static {
    /// Perform one POST with Bearer authentication and a JSON content type.
    /// Honor the supplied timeout and refuse redirects before following them.
    fn send(&self, request: BatchRequest<'_>) -> Result<BatchResponse, TransportError>;
}

pub(crate) struct LoopbackHttp {
    address: SocketAddr,
}

impl LoopbackHttp {
    pub(crate) fn new(host: &str) -> Result<Self, Error> {
        let address: SocketAddr = host
            .trim_end_matches('/')
            .strip_prefix("http://")
            .and_then(|address| address.parse().ok())
            .ok_or(Error::InvalidConfig)?;
        if !address.ip().is_loopback() || address.port() == 0 {
            return Err(Error::InvalidConfig);
        }
        Ok(Self { address })
    }
}

fn remaining(deadline: Instant) -> Result<Duration, TransportError> {
    let time = deadline.saturating_duration_since(Instant::now());
    if time.is_zero() {
        return Err(TransportError::Transient);
    }
    Ok(time)
}

impl Transport for LoopbackHttp {
    fn send(&self, request: BatchRequest<'_>) -> Result<BatchResponse, TransportError> {
        let deadline = Instant::now() + request.timeout;
        let mut stream = TcpStream::connect_timeout(&self.address, request.timeout)
            .map_err(|_| TransportError::Transient)?;
        let headers = format!(
            "POST /v1/batch HTTP/1.1\r\nHost: {}\r\nAuthorization: Bearer {}\r\nContent-Type: application/json\r\nUser-Agent: {}/{}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            self.address,
            request.write_key,
            crate::LIBRARY_NAME,
            crate::LIBRARY_VERSION,
            request.body.len(),
        );
        for mut bytes in [headers.as_bytes(), request.body] {
            while !bytes.is_empty() {
                stream
                    .set_write_timeout(Some(remaining(deadline)?))
                    .map_err(|_| TransportError::Transient)?;
                let written = stream.write(bytes).map_err(|_| TransportError::Transient)?;
                if written == 0 {
                    return Err(TransportError::Transient);
                }
                bytes = &bytes[written..];
            }
        }
        let mut response_status = None;
        match read_response(&mut stream, deadline, &mut response_status) {
            Err(_) if response_status == Some(400) => Ok(BatchResponse {
                status: 400,
                retry_after: None,
                body: Vec::new(),
            }),
            result => result,
        }
    }
}

fn read_response(
    stream: &mut TcpStream,
    deadline: Instant,
    response_status: &mut Option<u16>,
) -> Result<BatchResponse, TransportError> {
    let mut input = Vec::new();
    let mut buffer = [0; 8192];
    loop {
        stream
            .set_read_timeout(Some(remaining(deadline)?))
            .map_err(|_| TransportError::Transient)?;
        let count = stream
            .read(&mut buffer)
            .map_err(|_| TransportError::Transient)?;
        if input.len() + count > MAX_RESPONSE_BYTES {
            return Err(TransportError::Permanent);
        }
        input.extend_from_slice(&buffer[..count]);
        if let Some(response) = parse_response(&input, count == 0, response_status)? {
            return Ok(response);
        }
        if count == 0 {
            return Err(TransportError::Transient);
        }
    }
}

fn parse_response(
    input: &[u8],
    eof: bool,
    response_status: &mut Option<u16>,
) -> Result<Option<BatchResponse>, TransportError> {
    let mut headers = [httparse::EMPTY_HEADER; 64];
    let mut response = httparse::Response::new(&mut headers);
    let httparse::Status::Complete(body_offset) = response
        .parse(input)
        .map_err(|_| TransportError::Permanent)?
    else {
        return if input.len() > 16 * 1024 {
            Err(TransportError::Permanent)
        } else {
            Ok(None)
        };
    };
    let status = response.code.ok_or(TransportError::Permanent)?;
    *response_status = Some(status);
    let header = |name: &str| {
        response
            .headers
            .iter()
            .find(|entry| entry.name.eq_ignore_ascii_case(name))
            .and_then(|entry| std::str::from_utf8(entry.value).ok())
    };
    let retry_after = header("retry-after").map(str::to_owned);
    // Status and Retry-After are sufficient for failures other than collector item-level 400s.
    if !(200..300).contains(&status) && status != 400 {
        return Ok(Some(BatchResponse {
            status,
            retry_after,
            body: Vec::new(),
        }));
    }

    let body = &input[body_offset..];
    let body = if let Some(encoding) = header("transfer-encoding") {
        if !encoding.eq_ignore_ascii_case("chunked") {
            return Err(TransportError::Permanent);
        }
        if !eof {
            return Ok(None);
        }
        decode_chunked(body)?
    } else {
        if let Some(length) = header("content-length") {
            let expected = length
                .parse::<usize>()
                .map_err(|_| TransportError::Permanent)?;
            if expected > MAX_RESPONSE_BYTES - body_offset || body.len() > expected {
                return Err(TransportError::Permanent);
            }
            if body.len() < expected {
                return Ok(None);
            }
        } else if !eof {
            return Ok(None);
        }
        body.to_vec()
    };
    Ok(Some(BatchResponse {
        status,
        retry_after,
        body,
    }))
}

fn decode_chunked(mut input: &[u8]) -> Result<Vec<u8>, TransportError> {
    let mut body = Vec::new();
    loop {
        let end = input
            .windows(2)
            .position(|pair| pair == b"\r\n")
            .ok_or(TransportError::Transient)?;
        let size = std::str::from_utf8(&input[..end]).map_err(|_| TransportError::Permanent)?;
        let size = usize::from_str_radix(size.split(';').next().unwrap_or_default(), 16)
            .map_err(|_| TransportError::Permanent)?;
        input = &input[end + 2..];
        if size == 0 {
            if input.ends_with(b"\r\n") {
                return Ok(body);
            }
            return Err(TransportError::Transient);
        }
        if size > input.len().saturating_sub(2) || input.get(size..size + 2) != Some(b"\r\n") {
            return Err(TransportError::Transient);
        }
        body.extend_from_slice(&input[..size]);
        input = &input[size + 2..];
    }
}
