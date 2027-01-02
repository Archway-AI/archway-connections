import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { requestFailure, StudioApiError } from "../src/lib/studio-client.ts";

test("read failures explain server codes while preserving the original code", () => {
  for (const [code, message] of [
    ["internal_error", "The server could not complete the request. Try again."],
    ["forbidden", "You do not have permission to do this."],
    ["not_found", "The requested item could not be found."],
    ["retry", "The data is not ready yet. Try again shortly."],
    ["sync_busy", "This sync is busy. Wait for the current run to finish, then try again."],
    ["sync_not_paused", "This sync has resumed. Check its current status before running it."],
    ["unknown_future_code", "The request failed. Try again."],
  ] as const) {
    const error = new StudioApiError(500, code, code);
    assert.equal(error.message, message);
    assert.equal(error.code, code);
  }
});

test("a conflicting record type identifies the existing definition", () => {
  const error = new StudioApiError(409, "object_definition_conflict", "object_definition_conflict");
  assert.match(error.message, /record type.*existing definition/i);
  assert.equal(error.code, "object_definition_conflict");
});

test("each server refusal has an explanation", () => {
  const codes = new Set<string>();
  function collect(value: ts.Node) {
    if (ts.isConditionalExpression(value)) {
      collect(value.whenTrue);
      collect(value.whenFalse);
    } else if (ts.isObjectLiteralExpression(value)) {
      for (const field of value.properties) {
        if (ts.isPropertyAssignment(field) && field.name.getText() === "code") collect(field.initializer);
      }
    } else if (ts.isStringLiteralLike(value) && (/^[a-z0-9_-]+$/i.test(value.text) || value.text === "invalid config")) {
      codes.add(value.text);
    }
  }
  function visit(node: ts.Node) {
    if (ts.isPropertyAssignment(node) && node.name.getText() === "error") collect(node.initializer);
    if ((ts.isCallExpression(node) || ts.isNewExpression(node)) && ts.isIdentifier(node.expression)) {
      const name = node.expression.text;
      const args = node.arguments ?? [];
      if (["refuse", "fail", "Refusal", "ConfigV1ApplyError"].includes(name) && args[1]) collect(args[1]);
      if (name === "fail" && args[2] && ts.isNumericLiteral(args[1]!)) collect(args[2]);
      if (args[0] && [
        "studioErrorResponse", "ConfigAdapterError", "conflict", "OwnershipConflict", "OwnershipConflictError",
        "ObjectActionError", "ScoreInputError", "LiftInputError", "TriggerInputError",
      ].includes(name)) collect(args[0]);
    }
    if (ts.isFunctionDeclaration(node) && node.name && ["classifyConfigV1ValidationError", "extractUpstreamErrorCode"].includes(node.name.text)) {
      function returned(child: ts.Node) {
        if (ts.isReturnStatement(child) && child.expression) collect(child.expression);
        ts.forEachChild(child, returned);
      }
      returned(node);
    }
    if (ts.isTypeAliasDeclaration(node) && node.name.text === "GovernanceRefusal" && ts.isTypeLiteralNode(node.type)) {
      for (const member of node.type.members) {
        if (ts.isPropertySignature(member) && member.name.getText() === "code" && member.type && ts.isUnionTypeNode(member.type)) {
          for (const type of member.type.types) if (ts.isLiteralTypeNode(type)) collect(type.literal);
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  const roots = ["../../../packages/server/src/", "../../../packages/links/src/", "../src/app/api/"];
  const files = roots.flatMap(path =>
    ts.sys.readDirectory(fileURLToPath(new URL(path, import.meta.url)), [".ts"], ["**/*.test.ts"]),
  );
  files.push(fileURLToPath(new URL("../src/lib/studio-backend.ts", import.meta.url)));
  const host = ts.createCompilerHost({}, true);
  for (const file of files) {
    const source = host.getSourceFile(file, ts.ScriptTarget.Latest);
    assert.ok(source, file);
    visit(source);
  }
  assert.ok(codes.size > 250);
  for (const code of ["object_definition_conflict", "stale_preview", "WORKSPACE_REQUIRED", "warrant_required"]) assert.ok(codes.has(code), code);
  const fallback = requestFailure("unknown_future_code");
  const unexplained = [...codes].filter(code => {
    const message = requestFailure(code);
    return message === fallback || message === code || !message.trim();
  });
  assert.deepEqual(unexplained.sort(), []);
});

test("standalone and Console explain a refused change without suggesting a blind retry", async () => {
  const { errorText } = await import("../../../packages/studio/src/views/context.ts");
  const { StudioApiError: StandaloneError } = await import("../../../packages/studio/src/api-client.ts");
  const code = "object_definition_conflict";
  assert.ok(errorText(new StandaloneError("conflict", 409, code, null), "save").includes(requestFailure(code)));
  assert.match(errorText(new StandaloneError("unauthorized", 401, "profile_erased", null), "read"), /profile was erased/i);
  assert.match(errorText(new StandaloneError("forbidden", 403, "warrant_invalid", null), "save"), /approval/i);
  assert.doesNotMatch(new StudioApiError(409, "unknown_future_code", "unknown_future_code").message, /try again/i);
});
