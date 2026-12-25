import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildImportRow, CsvError, csvCell, csvLine, csvResponse, neutralizeFormula, parseCsv, planImportHeader, safeCsvFilename } from "../src/cdp/csv-io.ts";
import type { CsvLimits, CsvSource } from "../src/cdp/csv-io.ts";

async function rowsOf(source: CsvSource, limits: Partial<CsvLimits> = {}): Promise<string[][]> {
  const out: string[][] = [];
  for await (const row of parseCsv(source, limits)) out.push(row);
  return out;
}
const errorOf = async (source: CsvSource, limits: Partial<CsvLimits> = {}): Promise<CsvError> => {
  try {
    await rowsOf(source, limits);
  } catch (err) {
    assert.ok(err instanceof CsvError, String(err));
    return err;
  }
  throw new Error("expected a CsvError");
};

describe("CSV parser", () => {
  it("reads quoted commas, escaped quotes and embedded newlines", async () => {
    const rows = await rowsOf('a,b,c\r\n"x, y","say ""hi""","line1\nline2"\r\n');
    assert.deepEqual(rows, [["a", "b", "c"], ["x, y", 'say "hi"', "line1\nline2"]]);
  });

  it("accepts CRLF, LF and lone CR, with or without a trailing newline", async () => {
    const expected = [["a", "b"], ["1", "2"], ["3", "4"]];
    assert.deepEqual(await rowsOf("a,b\r\n1,2\r\n3,4"), expected);
    assert.deepEqual(await rowsOf("a,b\n1,2\n3,4\n"), expected);
    assert.deepEqual(await rowsOf("a,b\r1,2\r3,4\r"), expected);
    assert.deepEqual(await rowsOf("a,b\r\n1,2\n3,4\r"), expected);
  });

  it("does not split a CRLF that arrives across two chunks", async () => {
    assert.deepEqual(await rowsOf(["a,b\r", "\n1,2\r", "\n"]), [["a", "b"], ["1", "2"]]);
  });

  it("skips empty lines, keeps empty fields and quoted empty strings", async () => {
    assert.deepEqual(await rowsOf("a,b,c\n\n,,\n\"\",x,\n"), [["a", "b", "c"], ["", "", ""], ["", "x", ""]]);
    assert.deepEqual(await rowsOf('""\n'), [[""]]);
  });

  it("strips one UTF-8 BOM, from a string or from bytes", async () => {
    assert.deepEqual(await rowsOf("﻿email,name\na@x.io,A"), [["email", "name"], ["a@x.io", "A"]]);
    const bytes = new Uint8Array([0xef, 0xbb, 0xbf, ...Buffer.from("email\nb@x.io")]);
    assert.deepEqual(await rowsOf(bytes), [["email"], ["b@x.io"]]);
    assert.deepEqual(await rowsOf("a\n﻿b"), [["a"], ["﻿b"]]);
  });

  it("decodes a multi-byte character split across chunk boundaries at every byte offset", async () => {
    const text = 'name,city\r\n"Zoë, 日本語","🙂 Zürich"\r\n';
    const bytes = Buffer.from(text, "utf8");
    for (let cut = 1; cut < bytes.length; cut++) {
      const rows = await rowsOf([bytes.subarray(0, cut), bytes.subarray(cut)]);
      assert.deepEqual(rows, [["name", "city"], ["Zoë, 日本語", "🙂 Zürich"]], `cut at ${cut}`);
    }
    const oneByOne = Array.from(bytes, (_b, i) => bytes.subarray(i, i + 1));
    assert.deepEqual(await rowsOf(oneByOne), [["name", "city"], ["Zoë, 日本語", "🙂 Zürich"]]);
  });

  it("reads web streams and async iterables", async () => {
    const bytes = Buffer.from("a,b\n1,é\n", "utf8");
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.subarray(0, 6));
        controller.enqueue(bytes.subarray(6));
        controller.close();
      },
    });
    assert.deepEqual(await rowsOf(stream), [["a", "b"], ["1", "é"]]);
    async function* chunks() {
      yield "a,b\n";
      yield Buffer.from("2,3");
    }
    assert.deepEqual(await rowsOf(chunks()), [["a", "b"], ["2", "3"]]);
  });

  it("yields rows before the whole input is read", async () => {
    let pulled = 0;
    async function* chunks() {
      for (const part of ["a\n", "b\n", "c\n"]) {
        pulled++;
        yield part;
      }
    }
    const iterator = parseCsv(chunks());
    assert.deepEqual((await iterator.next()).value, ["a"]);
    assert.equal(pulled, 1);
    await iterator.return(undefined);
  });

  it("reports an unterminated quote with the row it opened in", async () => {
    const err = await errorOf('a,b\n1,2\n3,"oops\n4,5\n');
    assert.equal(err.code, "unterminated_quote");
    assert.equal(err.row, 3);
    assert.match(err.message, /row 3/);
  });

  it("rejects text after a closing quote", async () => {
    const err = await errorOf('a,b\n"x"y,2\n');
    assert.equal(err.code, "bad_quote");
    assert.equal(err.row, 2);
  });

  it("rejects invalid UTF-8", async () => {
    const err = await errorOf(new Uint8Array([0x61, 0x2c, 0xff, 0x0a]));
    assert.equal(err.code, "invalid_utf8");
    assert.equal((await errorOf(new Uint8Array([0x61, 0xe2, 0x82]))).code, "invalid_utf8");
  });

  it("enforces row, column, field and byte caps", async () => {
    const rows = await errorOf("a\nb\nc\nd\n", { maxRows: 3 });
    assert.equal(rows.code, "row_limit");
    assert.equal(rows.row, 4);
    assert.equal((await rowsOf("a\nb\nc\n", { maxRows: 3 })).length, 3);
    assert.equal((await errorOf("a,b,c\n", { maxColumns: 2 })).code, "column_limit");
    assert.equal((await errorOf(`a,${"x".repeat(11)}\n`, { maxFieldChars: 10 })).code, "field_limit");
    assert.equal((await errorOf('a,"' + "x".repeat(11) + '"\n', { maxFieldChars: 10 })).code, "field_limit");
    assert.equal((await errorOf(["abcd", "efgh"], { maxBytes: 7 })).code, "byte_limit");
    assert.equal((await errorOf("é".repeat(5), { maxBytes: 9 })).code, "byte_limit");
  });

  it("treats a quote inside an unquoted field as text", async () => {
    assert.deepEqual(await rowsOf('5" pipe,x\n'), [['5" pipe', "x"]]);
  });
});

describe("CSV serializer", () => {
  it("neutralizes every formula starter, including tab and carriage return", () => {
    for (const lead of ["=", "+", "-", "@", "\t", "\r"]) assert.equal(neutralizeFormula(`${lead}cmd|' /C calc'!A0`), `'${lead}cmd|' /C calc'!A0`);
    assert.equal(neutralizeFormula("plain"), "plain");
    assert.equal(neutralizeFormula(""), "");
    assert.equal(neutralizeFormula("a=b"), "a=b");
  });

  it("quotes only when needed and neutralizes before quoting", () => {
    assert.equal(csvCell("plain"), "plain");
    assert.equal(csvCell("a,b"), '"a,b"');
    assert.equal(csvCell('say "hi"'), '"say ""hi"""');
    assert.equal(csvCell("l1\nl2"), '"l1\nl2"');
    assert.equal(csvCell(" padded"), '" padded"');
    assert.equal(csvCell('=HYPERLINK("http://x","y")'), `"'=HYPERLINK(""http://x"",""y"")"`);
    assert.equal(csvCell("\tx"), "'\tx");
    assert.equal(csvCell("\rx"), "\"'\rx\"");
    assert.equal(csvCell(null), "");
    assert.equal(csvCell(undefined), "");
    assert.equal(csvCell(-5), "'-5");
    assert.equal(csvCell(true), "true");
    assert.equal(csvCell(new Date("2026-01-02T03:04:05Z")), "2026-01-02T03:04:05.000Z");
    assert.equal(csvCell({ a: 1 }), '"{""a"":1}"');
    assert.equal(csvLine(["a", "=b", 3]), "a,'=b,3\r\n");
  });

  it("round-trips hostile cells through the parser", async () => {
    const cells = ["a,b", 'q"uote', "multi\r\nline", "ünï", " edge ", "'=x"];
    const parsed = await rowsOf(csvLine(cells));
    assert.deepEqual(parsed, [cells]);
  });

  it("builds a safe download name", () => {
    assert.equal(safeCsvFilename('../../etc/passwd"; x=y'), "etc_passwd_x_y.csv");
    assert.equal(safeCsvFilename("list-1.csv"), "list-1.csv");
    assert.equal(safeCsvFilename(""), "export.csv");
    assert.equal(safeCsvFilename("a".repeat(300)).length, 104);
  });

  it("streams a response with the download headers", async () => {
    let produced = 0;
    async function* rows() {
      for (let i = 0; i < 3; i++) {
        produced++;
        yield [`id${i}`, "=evil"];
      }
    }
    const res = csvResponse({ filename: 'weird "name".csv', header: ["id", "note"], rows: rows() });
    assert.equal(res.headers.get("content-type"), "text/csv; charset=utf-8");
    assert.equal(res.headers.get("content-disposition"), 'attachment; filename="weird_name_.csv"');
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.equal(await res.text(), "id,note\r\nid0,'=evil\r\nid1,'=evil\r\nid2,'=evil\r\n");
    assert.equal(produced, 3);
  });

  it("cancels the row source when the client goes away", async () => {
    let closed = false;
    async function* rows() {
      try {
        for (let i = 0; ; i++) yield [`${i}`, "x".repeat(1000)];
      } finally {
        closed = true;
      }
    }
    const res = csvResponse({ filename: "x.csv", header: ["a", "b"], rows: rows() });
    const reader = res.body!.getReader();
    await reader.read();
    await reader.cancel();
    assert.equal(closed, true);
  });
});

describe("import row building", () => {
  const options = { source: "csv_import", defaultConsent: {} as { email?: "subscribed"; sms?: "subscribed" } };
  const plan = (header: string[]) => {
    const p = planImportHeader(header);
    assert.equal(typeof p, "object", String(p));
    return p as Exclude<typeof p, string>;
  };

  it("maps identifiers, consent columns and traits", () => {
    const p = plan(["Email", "PHONE", "external_id", "email_consent", "sms_consent", "first name", "plan"]);
    const row = buildImportRow(p, ["A@X.io", "+1 415 555 0100", "ext-1", "Subscribed", "unsubscribed", "Ana", ""], options);
    assert.equal(typeof row, "object");
    const built = row as Exclude<typeof row, string>;
    assert.equal(built.input.email, "A@X.io");
    assert.equal(built.input.external_id, "ext-1");
    assert.deepEqual(built.traits, { "first name": "Ana" });
    assert.deepEqual(built.consent, [{ channel: "email", status: "subscribed" }, { channel: "sms", status: "unsubscribed" }]);
  });

  it("refuses bad headers", () => {
    assert.match(String(planImportHeader(["name"])), /at least one of email/);
    assert.match(String(planImportHeader(["email", "EMAIL"])), /more than once/);
    assert.match(String(planImportHeader(["email", ""])), /empty/);
    assert.match(String(planImportHeader(["email", "__proto__"])), /not a valid trait name/);
    assert.match(String(planImportHeader(["email", "9bad"])), /not a valid trait name/);
    assert.match(String(planImportHeader(["email", ...Array.from({ length: 101 }, (_v, i) => `t${i}`)])), /more than 100/);
  });

  it("refuses bad rows without echoing values", () => {
    const p = plan(["email", "phone", "email_consent", "note"]);
    const message = (cells: string[]) => buildImportRow(p, cells, options) as string;
    assert.match(message(["", "", "", "x"]), /no email, phone/);
    assert.match(message(["not-an-email", "", "", ""]), /not a valid address/);
    assert.match(message(["", "12", "", ""]), /not a valid number/);
    assert.match(message(["a@x.io", "", "maybe", ""]), /must be subscribed/);
    assert.match(message(["", "+14155550100", "subscribed", ""]), /no email/);
    assert.match(message(["a@x.io", "", "", "x".repeat(1025)]), /longer than 1024/);
    assert.match(message(["a@x.io"]), /Expected 4 fields/);
    assert.doesNotMatch(message(["secret@@x", "", "", ""]), /secret/);
  });

  it("applies default consent only when the row has the address, and demands TCPA proof for SMS", () => {
    const p = plan(["email", "phone"]);
    const withDefault = { source: "s", defaultConsent: { email: "subscribed" as const, sms: "subscribed" as const } };
    const row = buildImportRow(p, ["a@x.io", ""], withDefault) as Exclude<ReturnType<typeof buildImportRow>, string>;
    assert.deepEqual(row.consent, [{ channel: "email", status: "subscribed" }]);
    assert.match(buildImportRow(p, ["", "+14155550100"], withDefault) as string, /tcpa_sender_id/);
    const tcpa = { sender_id: "brand", disclosure_copy_hash: "a".repeat(64) };
    const ok = buildImportRow(p, ["", "+14155550100"], { ...withDefault, tcpa }) as Exclude<ReturnType<typeof buildImportRow>, string>;
    assert.equal(ok.input.consent?.[0]?.tcpa_evidence?.opt_in_method, "import");
  });
});
