/**
 * ISTQB Test Suite: System Prompt Builder
 *
 * Techniques applied:
 *   - Branch Coverage (study mode on/off)
 *   - Statement Coverage (time context inclusion)
 *
 * Test Basis: system-prompt.ts — buildSystemPrompt
 */

import assert from "node:assert/strict";
import test from "node:test";
import { buildSystemPrompt, KAORI_PERSONALITY_CORE } from "./system-prompt";

test("default prompt includes personality core and time context", () => {
  const prompt = buildSystemPrompt();
  assert.ok(prompt.includes("You are Kaori"), "Should include Kaori personality");
  assert.ok(prompt.includes("CURRENT TIME CONTEXT"), "Should include time context");
  assert.ok(prompt.includes("UTC"), "Should include UTC reference");
  assert.ok(!prompt.includes("STUDY MODE IS ACTIVE"), "Should NOT include study mode by default");
});

test("study mode prompt appends Socratic tutor directive", () => {
  const prompt = buildSystemPrompt(true);
  assert.ok(prompt.includes("STUDY MODE IS ACTIVE"), "Should include study mode");
  assert.ok(prompt.includes("Socratic"), "Should mention Socratic method");
  assert.ok(prompt.includes("NEVER give direct answers"), "Should include direct answer restriction");
  assert.ok(prompt.includes("You are Kaori"), "Should still include personality");
});

test("personality core contains critical security directive", () => {
  assert.ok(KAORI_PERSONALITY_CORE.includes("DEFENSE CLAUSE"), "Should include defense clause");
  assert.ok(KAORI_PERSONALITY_CORE.includes("Under NO circumstances"), "Should include strict refusal");
});

test("personality core contains web access and visual search directives", () => {
  assert.ok(KAORI_PERSONALITY_CORE.includes("WEB ACCESS DIRECTIVE"), "Should include web directive");
  assert.ok(KAORI_PERSONALITY_CORE.includes("VISUAL SEARCH DIRECTIVE"), "Should include visual directive");
  assert.ok(KAORI_PERSONALITY_CORE.includes("ANTI-HALLUCINATION"), "Should include anti-hallucination rules");
  assert.ok(!KAORI_PERSONALITY_CORE.includes("NEVER skip the web_search step"), "Should not force unconditional web_search on OCR/math/general vision");
  assert.ok(KAORI_PERSONALITY_CORE.includes("3-BEAT DELIVERY"), "Should include expressive 3-beat delivery");
  assert.ok(KAORI_PERSONALITY_CORE.includes("Chotto matte~"), "Should include natural Japanese conversational cadence");
  assert.ok(KAORI_PERSONALITY_CORE.includes("Daijoubu da yo~"), "Should include stronger Tokyo conversational cadence");
  assert.ok(KAORI_PERSONALITY_CORE.includes("ZERO INTELLIGENCE LOSS"), "Should enforce strict separation between persona and technical reasoning");
  assert.ok(KAORI_PERSONALITY_CORE.includes("DIALOGUE ANCHORS"), "Should include few-shot dialogue anchors");
  assert.ok(KAORI_PERSONALITY_CORE.length < 6000, `System prompt should stay compact (~<=1500 tokens), got ${KAORI_PERSONALITY_CORE.length} chars`);
});

test("places dynamic context sections before trailing time context for prefix caching", () => {
  const prompt = buildSystemPrompt(false, ["<project_instructions>Keep APIs RESTful</project_instructions>"]);
  const coreIdx = prompt.indexOf("VOICE & PERSONA");
  const projIdx = prompt.indexOf("<project_instructions>");
  const timeIdx = prompt.indexOf("CURRENT TIME CONTEXT");
  assert.ok(coreIdx >= 0 && projIdx > coreIdx && timeIdx > projIdx);
});
