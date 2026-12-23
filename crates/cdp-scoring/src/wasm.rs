// SPDX-License-Identifier: Apache-2.0

use super::*;
use std::sync::Mutex;

const MAX_ROWS: usize = 20_000;
const IN_HEADER: usize = 8;
const IN_WIDTH: usize = 35;
const OUT_HEADER: usize = 7;
const OUT_WIDTH: usize = 37;

struct Buffers {
    input: Vec<f64>,
    output: Vec<f64>,
}

static BUFFERS: Mutex<Buffers> = Mutex::new(Buffers {
    input: Vec::new(),
    output: Vec::new(),
});

#[unsafe(no_mangle)]
pub extern "C" fn scoring_input(rows: usize) -> *mut f64 {
    let mut buffers = BUFFERS.lock().unwrap();
    buffers.input.clear();
    buffers.output.clear();
    if rows > MAX_ROWS {
        return std::ptr::null_mut();
    }
    buffers.input.resize(IN_HEADER + rows * IN_WIDTH, 0.);
    buffers.input.as_mut_ptr()
}

#[unsafe(no_mangle)]
pub extern "C" fn score_profiles(rows: usize) -> *const f64 {
    let mut buffers = BUFFERS.lock().unwrap();
    if rows > MAX_ROWS || buffers.input.len() != IN_HEADER + rows * IN_WIDTH {
        return std::ptr::null();
    }
    let input = &buffers.input;
    let (mut rfm, mut clv, mut engagement, mut histograms) = (
        Vec::with_capacity(rows),
        Vec::with_capacity(rows),
        Vec::with_capacity(rows),
        Vec::with_capacity(rows),
    );
    let mut prior = [0.; 24];
    for values in input[IN_HEADER..].chunks_exact(IN_WIDTH) {
        rfm.push(RfmFeatures {
            recency_days: values[0],
            frequency_count: values[1],
            monetary_net: values[2],
        });
        clv.push(ClvFeatures {
            frequency: values[3],
            recency: values[4],
            age: values[5],
            monetary_avg: values[6],
        });
        engagement.push(EngagementFeatures {
            verified_opens: values[7],
            human_clicks: values[8],
            sessions: values[9],
            purchases: values[10],
        });
        let histogram: [f64; 24] = values[11..].try_into().unwrap();
        for (sum, &events) in prior.iter_mut().zip(&histogram) {
            *sum += bounded_positive(events, 1e6);
        }
        histograms.push(histogram);
    }
    let fitting_cohort: Vec<_> = clv
        .iter()
        .zip(&rfm)
        .filter_map(|(clv, rfm)| (rfm.frequency_count >= 1.).then_some(*clv))
        .collect();
    let model = match input[0] {
        0. => calibrate(&fitting_cohort),
        1. => Model::from_array(input[1..IN_HEADER].try_into().unwrap()).normalized(),
        _ => return std::ptr::null(),
    };

    let rfm = score_rfm_batch(&rfm);
    let clv = score_clv_bgnbd_batch(&clv, model);
    let engagement = score_engagement_sunset_batch(&engagement);
    let send = score_send_time_affinity_batch(&histograms, prior);
    buffers.output.clear();
    buffers.output.reserve(OUT_HEADER + rows * OUT_WIDTH);
    buffers.output.extend_from_slice(&model.as_array());
    for (((r, c), e), h) in rfm.into_iter().zip(clv).zip(engagement).zip(send) {
        buffers.output.extend_from_slice(&[
            f64::from(r.recency),
            f64::from(r.frequency),
            f64::from(r.monetary),
            f64::from(r.segment as u8),
            c.p_alive,
            c.predicted_orders_90d,
            c.predicted_clv_365d,
            c.expected_next_order_days.unwrap_or(-1.),
            e.score_0_100,
            f64::from(e.status as u8),
            h.best_local_hour as f64,
            h.confidence_0_1,
        ]);
        buffers.output.extend_from_slice(&h.distribution);
        // Appended last so the existing column offsets stay put.
        buffers.output.push(c.predicted_aov);
    }
    buffers.output.as_ptr()
}
