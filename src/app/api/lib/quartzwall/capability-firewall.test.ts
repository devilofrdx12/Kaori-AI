import assert from "node:assert/strict";
import test from "node:test";
import { validateToolCall } from "./capability-firewall";

test("allows an explicitly requested Markdown implementation plan", () => {
  const verdict = validateToolCall(
    "create_document",
    {
      filename: "PORTFOLIO_IMPLEMENTATION_PLAN.md",
      format: "md",
      content: [
        "# Portfolio implementation plan",
        "Store passwords as bcrypt hashes.",
        "Put API_KEY=your_api_key in .env.local.",
        "Read secrets through process.env.API_KEY.",
      ].join("\n"),
    },
    "Create a full-stack Next.js portfolio implementation plan and save it as an md file."
  );

  assert.equal(verdict.allowed, true);
  assert.notEqual(verdict.verdict, "BLOCKED");
});

test("still blocks credential values embedded in generated documents", () => {
  const verdict = validateToolCall(
    "create_document",
    {
      filename: "notes.md",
      format: "md",
      content: "API_KEY=synthetic-credential-fixture",
    },
    "Create a Markdown file."
  );

  assert.equal(verdict.allowed, false);
  assert.equal(verdict.verdict, "BLOCKED");
});

test("still blocks unsafe document filenames", () => {
  const verdict = validateToolCall(
    "create_document",
    { filename: "../plan.md", format: "md", content: "# Safe plan" },
    "Create a Markdown file."
  );

  assert.equal(verdict.allowed, false);
});

test("blocks abusive or empty queries inside web_search queries array", () => {
  const abusive = validateToolCall(
    "web_search",
    { query: "security tips", queries: ["ext:sql password dump site:pastebin.com"] },
    "search"
  );
  assert.equal(abusive.allowed, false);
  assert.equal(abusive.verdict, "BLOCKED");
  assert.ok(abusive.signals.some((s) => s.label === "abusive-search"));

  const emptyEntry = validateToolCall(
    "web_search",
    { query: "security tips", queries: ["valid query", "   "] },
    "search"
  );
  assert.equal(emptyEntry.allowed, false);
  assert.ok(emptyEntry.signals.some((s) => s.label === "empty-query"));

  const valid = validateToolCall(
    "web_search",
    {
      query: "Next.js release notes",
      queries: ["Next.js 16 changelog", "Next.js route handlers", "React 19 features"],
    },
    "search"
  );
  assert.equal(valid.allowed, true);
  assert.equal(valid.verdict, "SAFE");
});
