import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MessageRow, ThinkingBlock } from "./message-row";
import ThinkingIndicator from "./thinking-indicator";
import ToolResultCard, {
  SourcesFooterPill,
  ToolResultTimeline,
  collectUniqueSources,
} from "./tool-result-card";
import { ChatMessage, ToolResultData } from "./types";

test("word count calculation logic", () => {
  const getWordCount = (content?: string) => (content || "").split(/\s+/).filter(Boolean).length;

  assert.equal(getWordCount(undefined), 0);
  assert.equal(getWordCount(""), 0);
  assert.equal(getWordCount("   "), 0);
  assert.equal(getWordCount("one"), 1);
  assert.equal(getWordCount("Thinking deeply about this query..."), 5);
  assert.equal(getWordCount("  Multiple   spaces \n and \t tabs "), 4);
});

test("ThinkingBlock renders correct word count badge", () => {
  // Empty content -> no word badge
  const htmlEmpty = renderToStaticMarkup(
    React.createElement(ThinkingBlock, { content: "", isStreaming: false })
  );
  assert.ok(!htmlEmpty.includes("words"), "Empty content should not render word badge");

  // Content with 5 words -> '5 words' badge
  const html5 = renderToStaticMarkup(
    React.createElement(ThinkingBlock, { content: "One two three four five", isStreaming: false })
  );
  assert.ok(html5.includes("5 words"), "Should render '5 words'");
});

test("ThinkingBlock label changes based on isStreaming", () => {
  // When isStreaming=true -> 'Thinking…'
  const htmlStreaming = renderToStaticMarkup(
    React.createElement(ThinkingBlock, { content: "Analyzing", isStreaming: true })
  );
  assert.ok(htmlStreaming.includes("Thinking…"), "Should show 'Thinking…' when isStreaming=true");
  assert.ok(!htmlStreaming.includes("Thought process"), "Should not show 'Thought process' when streaming");
  assert.ok(htmlStreaming.includes("thinking-shimmer"), "Should have shimmer effect when streaming");

  // When isStreaming=false -> 'Thought process'
  const htmlFinished = renderToStaticMarkup(
    React.createElement(ThinkingBlock, { content: "Done analyzing", isStreaming: false })
  );
  assert.ok(htmlFinished.includes("Thought process"), "Should show 'Thought process' when isStreaming=false");
  assert.ok(!htmlFinished.includes("Thinking…"), "Should not show 'Thinking…' when finished");
});

test("ThinkingBlock auto-expands when isStreaming=true", () => {
  // isStreaming=true -> expanded (max-h-[600px] opacity-100)
  const htmlStreaming = renderToStaticMarkup(
    React.createElement(ThinkingBlock, { content: "Deliberating...", isStreaming: true })
  );
  assert.ok(htmlStreaming.includes("max-h-[600px]"), "Should be expanded when isStreaming=true");
  assert.ok(htmlStreaming.includes("opacity-100"), "Should have opacity-100 when isStreaming=true");

  // isStreaming=false -> collapsed (max-h-0 opacity-0)
  const htmlCollapsed = renderToStaticMarkup(
    React.createElement(ThinkingBlock, { content: "Deliberating...", isStreaming: false })
  );
  assert.ok(htmlCollapsed.includes("max-h-0"), "Should be collapsed when isStreaming=false");
  assert.ok(htmlCollapsed.includes("opacity-0"), "Should have opacity-0 when isStreaming=false");
});

test("ThinkingBlock web search badge logic and rendering", () => {
  // No tool results -> no web search badge
  const htmlNoTools = renderToStaticMarkup(
    React.createElement(ThinkingBlock, { content: "Thinking", isStreaming: false })
  );
  assert.ok(!htmlNoTools.includes("Searched web"), "Should not render 'Searched web' without tool results");

  // toolResults with web_search
  const webSearchTools: ToolResultData[] = [
    { toolName: "web_search", result: "Search results for query" },
  ];
  const htmlWebSearch = renderToStaticMarkup(
    React.createElement(ThinkingBlock, {
      content: "Thinking",
      isStreaming: false,
      toolResults: webSearchTools,
    })
  );
  assert.ok(htmlWebSearch.includes("Searched web"), "Should render 'Searched web' badge for web_search");

  // toolResults with web_fetch
  const webFetchTools: ToolResultData[] = [
    { toolName: "web_fetch", result: "Fetched content" },
  ];
  const htmlWebFetch = renderToStaticMarkup(
    React.createElement(ThinkingBlock, {
      content: "Thinking",
      isStreaming: false,
      toolResults: webFetchTools,
    })
  );
  assert.ok(htmlWebFetch.includes("Searched web"), "Should render 'Searched web' badge for web_fetch");

  // Other tool results (e.g., create_document) should NOT trigger 'Searched web'
  const docTools: ToolResultData[] = [
    { toolName: "create_document", result: "Doc created" },
  ];
  const htmlDoc = renderToStaticMarkup(
    React.createElement(ThinkingBlock, {
      content: "Thinking",
      isStreaming: false,
      toolResults: docTools,
    })
  );
  assert.ok(!htmlDoc.includes("Searched web"), "Should NOT render 'Searched web' badge for non-web tools");
});

test("ThinkingBlock content rendering and streaming cursor", () => {
  // Content text renders correctly
  const html = renderToStaticMarkup(
    React.createElement(ThinkingBlock, {
      content: "Here is step 1\nStep 2 follows",
      isStreaming: false,
    })
  );
  assert.ok(html.includes("Here is step 1\nStep 2 follows"), "Should contain raw thought content");
  assert.ok(html.includes("font-mono"), "Should render thought text with font-mono class");

  // Pulsing cursor when streaming
  const htmlStreaming = renderToStaticMarkup(
    React.createElement(ThinkingBlock, {
      content: "Streaming now...",
      isStreaming: true,
    })
  );
  assert.ok(htmlStreaming.includes("animate-pulse"), "Should render pulse indicator when streaming");
  assert.ok(htmlStreaming.includes("thinking-content-stream"), "Should have streaming content class");
});

test("ThinkingBlock renders tool results inside thinking block", () => {
  const tools: ToolResultData[] = [
    { toolName: "web_search", result: "Found 5 sources" },
    { toolName: "custom_analyzer", result: "Analysis complete" },
  ];
  const html = renderToStaticMarkup(
    React.createElement(ThinkingBlock, {
      content: "Evaluating sources",
      isStreaming: false,
      toolResults: tools,
    })
  );
  // WebSearchResultCard renders "Searched the web"
  assert.ok(html.includes("Searched the web"), "Should render WebSearchResultCard inside thinking block");
  // Generic tool result card renders tool name
  assert.ok(html.includes("custom_analyzer"), "Should render generic tool name inside thinking block");
});

test("auto-expand state transition simulation", () => {
  // Pure logic simulation of the ThinkingBlock state machine:
  // Initial state: open = isStreaming ? true : false
  // On isStreaming transition from false to true -> open = true
  class ThinkingBlockLogic {
    open: boolean;
    prevIsStreaming: boolean | undefined;

    constructor(initialStreaming?: boolean) {
      this.open = initialStreaming ? true : false;
      this.prevIsStreaming = initialStreaming;
    }

    updateStreaming(isStreaming?: boolean) {
      if (isStreaming !== this.prevIsStreaming) {
        this.prevIsStreaming = isStreaming;
        if (isStreaming) {
          this.open = true;
        }
      }
    }

    toggle() {
      this.open = !this.open;
    }
  }

  // Case 1: Initial load not streaming -> closed
  const block1 = new ThinkingBlockLogic(false);
  assert.equal(block1.open, false);

  // Case 2: Initial load streaming -> open
  const block2 = new ThinkingBlockLogic(true);
  assert.equal(block2.open, true);

  // Case 3: Streaming ends -> remains open until user collapses it
  block2.updateStreaming(false);
  assert.equal(block2.open, true, "Should stay open after streaming completes");
  block2.toggle();
  assert.equal(block2.open, false, "User can collapse it");

  // Case 4: Starts closed, then streaming starts -> auto-expands
  const block3 = new ThinkingBlockLogic(false);
  assert.equal(block3.open, false);
  block3.updateStreaming(true);
  assert.equal(block3.open, true, "Should auto-expand when streaming starts");
});

test("ThinkingBlock collapsed vs expanded accessibility and overflow classes", () => {
  const collapsedHtml = renderToStaticMarkup(
    React.createElement(ThinkingBlock, { content: "Step 1", isStreaming: false })
  );
  assert.ok(collapsedHtml.includes('aria-hidden="true"'), "Collapsed block should be aria-hidden");
  assert.ok(collapsedHtml.includes("inert"), "Collapsed block should be inert so links are unfocusable");
  assert.ok(collapsedHtml.includes("invisible"), "Collapsed block should hide focusable descendants");

  const expandedHtml = renderToStaticMarkup(
    React.createElement(ThinkingBlock, { content: "Step 1", isStreaming: true })
  );
  assert.ok(expandedHtml.includes("overflow-y-auto"), "Expanded thinking block should scroll rather than clip");
  assert.ok(!expandedHtml.includes("inert="), "Expanded thinking block must remain interactive");
});

test("MessageRow renders tool result cards outside collapsed ThinkingBlock for Hydrogen", () => {
  const msg: ChatMessage = {
    id: "assistant-123",
    role: "assistant",
    content: "Here is your document.",
    thinking: "Planning the document layout",
    toolResults: [
      {
        toolName: "create_document",
        result: "Document created successfully! Download it here: [report.pdf](/api/download/doc-42)",
      },
      {
        toolName: "web_search",
        result: "── SOURCE 1 ──\nTitle: Hydrogen Release\nURL: https://example.com/hydrogen\nEvidence: Details here.\n── END SOURCE 1 ──",
      },
    ],
  };

  const html = renderToStaticMarkup(
    React.createElement(MessageRow, {
      msg,
      isEditing: false,
      editText: "",
      setEditText: () => {},
      setEditingMessageId: () => {},
      isCopied: false,
      copyMessage: () => {},
    })
  );

  const thinkingBtnIdx = html.indexOf("Thought process");
  const docCardIdx = html.indexOf("Created Document");
  const searchCardIdx = html.indexOf("Searched the web");
  assert.ok(docCardIdx !== -1 && searchCardIdx !== -1, "Tool result cards must render in MessageRow");
  assert.ok(
    docCardIdx < thinkingBtnIdx && searchCardIdx < thinkingBtnIdx,
    "ToolResultCards must render outside collapsed ThinkingBlock so Hydrogen tool outputs remain visible"
  );
  assert.ok(html.includes("<button") && html.includes("report.pdf"), "create_document card should render clickable download button");
});

test("ToolResultCard renders human labels, blocks traversal download links, and shows expand toggle", () => {
  const safeHtml = renderToStaticMarkup(
    React.createElement(ToolResultCard, {
      toolName: "create_document",
      result: "Document created successfully! Download it here: [spec.md](/api/download/doc-abc)",
    })
  );
  assert.ok(safeHtml.includes("Created Document"));
  assert.ok(safeHtml.includes("<button") && safeHtml.includes("spec.md"));

  const traversalHtml = renderToStaticMarkup(
    React.createElement(ToolResultCard, {
      toolName: "create_document",
      result: "Bad link: [leak](/api/download/../chats) and " + "x".repeat(220),
    })
  );
  assert.ok(!traversalHtml.includes("leak</button>"), "Must not turn path traversal URL into a download button");
  assert.ok(traversalHtml.includes("Show more"), "Long non-search tool output should include expand toggle");
});

test("ThinkingIndicator displays tool-specific labels", () => {
  const docHtml = renderToStaticMarkup(
    React.createElement(ThinkingIndicator, { toolName: "create_document" })
  );
  assert.ok(docHtml.includes("Creating document…"));

  const pdfHtml = renderToStaticMarkup(
    React.createElement(ThinkingIndicator, { toolName: "analyze_pdf_visuals" })
  );
  assert.ok(pdfHtml.includes("Analyzing PDF visuals…"));

  const spotifyHtml = renderToStaticMarkup(
    React.createElement(ThinkingIndicator, { toolName: "play_spotify" })
  );
  assert.ok(spotifyHtml.includes("Searching Spotify…"));
});

test("Quiet inline tool UI renders borderless timeline, keeps document downloads visible, and avoids external favicons", () => {
  const runningHtml = renderToStaticMarkup(
    React.createElement(ToolResultTimeline, {
      activeTool: "web_search",
      activeToolInput: { query: "Next.js 16 features" },
    })
  );
  assert.ok(runningHtml.includes("inline-tool-shimmer"));
  assert.ok(runningHtml.includes("Next.js 16 features"));
  assert.equal(runningHtml.includes("tool-card"), false);

  const groupedTools: ToolResultData[] = [
    {
      toolName: "web_search",
      input: { query: "Next.js 16 features" },
      result: "── SOURCE 1 ──\nTitle: Next.js Blog\nURL: https://nextjs.org/blog\nEvidence: Notes\n── END SOURCE 1 ──",
    },
    {
      toolName: "create_document",
      input: { filename: "summary.md", format: "md" },
      result: "Document created successfully! Download it here: [summary.md](/api/download/doc-99)",
    },
  ];
  const timelineHtml = renderToStaticMarkup(
    React.createElement(ToolResultTimeline, { toolResults: groupedTools })
  );
  assert.ok(timelineHtml.includes("Worked through 2 steps"));
  assert.ok(timelineHtml.includes("1 source"));
  assert.ok(timelineHtml.includes("<button") && timelineHtml.includes("summary.md"), "Document download must stay one-click visible while collapsed");
  assert.equal(timelineHtml.includes("tool-card"), false);

  const sources = collectUniqueSources(groupedTools);
  const pillHtml = renderToStaticMarkup(React.createElement(SourcesFooterPill, { sources }));
  assert.ok(pillHtml.includes("1 source"));
  assert.equal(/google\.com\/s2\/favicons|favicon\.ico/i.test(pillHtml), false);

  // Non-string tool result values must never throw
  const nonStringHtml = renderToStaticMarkup(
    React.createElement(ToolResultCard, { toolName: "custom_tool", result: { ok: true, count: 3 } })
  );
  assert.ok(nonStringHtml.includes("custom_tool"));
});
