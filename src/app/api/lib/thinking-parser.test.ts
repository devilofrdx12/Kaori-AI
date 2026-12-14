import assert from "node:assert/strict";
import test from "node:test";
import { createReasoningSummaryParser } from "./thinking-parser";

test("parses <think> tags into summary and answer", () => {
  let summary = "";
  let answer = "";
  const parser = createReasoningSummaryParser(
    (s) => { summary += s; },
    (a) => { answer += a; }
  );

  parser.push("<think>Let me analyze the problem first.</think>Here is the answer!");
  parser.flush();

  assert.equal(summary, "Let me analyze the problem first.");
  assert.equal(answer, "Here is the answer!");
});

test("parses <reasoning_summary> and <final_answer> tags", () => {
  let summary = "";
  let answer = "";
  const parser = createReasoningSummaryParser(
    (s) => { summary += s; },
    (a) => { answer += a; }
  );

  parser.push("<reasoning_summary>Reviewing codebase.</reasoning_summary><final_answer>All clean.</final_answer>");
  parser.flush();

  assert.equal(summary, "Reviewing codebase.");
  assert.equal(answer, "All clean.");
});

test("passes plain text straight through without delay", () => {
  let summary = "";
  let answer = "";
  const parser = createReasoningSummaryParser(
    (s) => { summary += s; },
    (a) => { answer += a; }
  );

  parser.push("Hello! How can I help you today?");
  parser.flush();

  assert.equal(summary, "");
  assert.equal(answer, "Hello! How can I help you today?");
});

test("handles chunked streaming of <think> tags", () => {
  let summary = "";
  let answer = "";
  const parser = createReasoningSummaryParser(
    (s) => { summary += s; },
    (a) => { answer += a; }
  );

  parser.push("<th");
  parser.push("ink>I am");
  parser.push(" thinking deeply");
  parser.push("</th");
  parser.push("ink>Hello world");
  parser.flush();

  assert.equal(summary, "I am thinking deeply");
  assert.equal(answer, "Hello world");
});

test("handles split <think> marker mid-answer during passthrough without leaking tag prefix", () => {
  let summary = "";
  let answer = "";
  const parser = createReasoningSummaryParser(
    (s) => { summary += s; },
    (a) => { answer += a; }
  );

  parser.push("Sure! <thi");
  parser.push("nk>Checking details</think>Done.");
  parser.flush();

  assert.equal(summary, "Checking details");
  assert.equal(answer, "Sure! Done.");
});

test("handles case-insensitive <THINK> mid-answer during passthrough", () => {
  let summary = "";
  let answer = "";
  const parser = createReasoningSummaryParser(
    (s) => { summary += s; },
    (a) => { answer += a; }
  );

  parser.push("Intro <THINK>Step 1</think>Outro");
  parser.flush();

  assert.equal(summary, "Step 1");
  assert.equal(answer, "Intro Outro");
});

test("handles case-insensitive prefix and answer_prefix tags including split chunks", () => {
  let summary = "";
  let answer = "";
  const parser = createReasoningSummaryParser(
    (s) => { summary += s; },
    (a) => { answer += a; }
  );

  parser.push("  <TH");
  parser.push("INK>Upper reasoning</THINK>");
  parser.push("<ANS");
  parser.push("WER>Hi</ans");
  parser.push("wer>");
  parser.flush();

  assert.equal(summary, "Upper reasoning");
  assert.equal(answer, "Hi");
});

test("holds split </answer> closing prefix without leaking into answer", () => {
  let summary = "";
  let answer = "";
  const parser = createReasoningSummaryParser(
    (s) => { summary += s; },
    (a) => { answer += a; }
  );

  parser.push("<reasoning_summary>Plan</reasoning_summary><answer>Hello</ans");
  assert.equal(answer, "Hello");
  parser.push("wer>");
  parser.flush();

  assert.equal(summary, "Plan");
  assert.equal(answer, "Hello");
});

test("preserves trailing text and tool XML after </final_answer> or </answer>", () => {
  let summary = "";
  let answer = "";
  const parser = createReasoningSummaryParser(
    (s) => { summary += s; },
    (a) => { answer += a; }
  );

  parser.push("<reasoning_summary>Need web search.</reasoning_summary><final_answer>Searching...</final_answer>");
  parser.push("<tool_call><function=web_search><parameter=query>kaori</parameter></function></tool_call>");
  parser.flush();

  assert.equal(summary, "Need web search.");
  assert.equal(
    answer,
    "Searching...<tool_call><function=web_search><parameter=query>kaori</parameter></function></tool_call>"
  );
});

test("detects <thought>, <reasoning>, and <reasoning_summary> in passthrough mode", () => {
  let summary = "";
  let answer = "";
  const parser = createReasoningSummaryParser(
    (s) => { summary += s; },
    (a) => { answer += a; }
  );

  parser.push("A <tho");
  parser.push("ught>T1</thought> B <reas");
  parser.push("oning>T2</reasoning> C <reasoning_summary>T3</reasoning_summary> D");
  parser.flush();

  assert.equal(summary, "T1T2T3");
  assert.equal(answer, "A  B  C  D");
});
