import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { materializeOutput } from "../src/handlers/materializeOutput.js";

// A saved result's next-page token is usually written after the items, at the
// end of the file (FOX-13381: a Gmail search on a 325-mail inbox). The view the
// AI reads must show the end as well as the start, so it pages with the token
// the service returned instead of guessing one.

const TOKEN = "17711733849951463111";

function gmailShapedResult(emailCount: number): string {
  const emails = Array.from({ length: emailCount }, (_, i) => ({
    id: `msg${i}`,
    threadId: `thr${i}`,
    subject: `Made-up subject ${i}`,
    from: "jane@example.com",
    body: "Body text for a made-up email. ".repeat(20),
  }));
  return JSON.stringify({
    emails,
    nextPageToken: TOKEN,
    resultSummary: {
      total: 325,
      returned: emailCount,
      hasMore: true,
      searchCriteria: { isUnread: true, labels: ['<untrusted-content source="google-workspace:gmail:search">INBOX</untrusted-content>'] },
    },
  });
}

describe("materializeOutput: the short view shows the end of a saved result", () => {
  let tempWorkspace: string;

  beforeEach(async () => {
    tempWorkspace = await fs.mkdtemp(path.join(os.tmpdir(), "rebel-mcp-preview-end-"));
  });

  afterEach(async () => {
    await fs.rm(tempWorkspace, { recursive: true, force: true });
  });

  it("puts a trailing next-page token of a saved JSON result in the view", async () => {
    const result = await materializeOutput(
      "GoogleWorkspace", "search_workspace_emails", {},
      { content: [{ type: "text", text: gmailShapedResult(100) }], isError: false },
      10, tempWorkspace, 20_000,
    );
    expect(result?.result.status).toBe("materialized");
    expect(result?.result.preview).not.toContain(TOKEN);
    expect(result?.result.preview_end).toContain(`"nextPageToken": "${TOKEN}"`);
    const saved = await fs.readFile(path.join(tempWorkspace, result!.result.file_path as string), "utf8");
    expect(saved.endsWith(result!.result.preview_end as string)).toBe(true);
  });

  it("gives a failed result no end view", async () => {
    const text = "Made-up error text. ".repeat(2_000) + '{"details":{"workspace":"example-workspace"}}';
    const result = await materializeOutput(
      "ExampleConnector", "search", {},
      { content: [{ type: "text", text }], isError: true },
      10, tempWorkspace, 20_000,
    );
    expect(result?.result.status).toBe("materialized");
    expect(result?.result).not.toHaveProperty("preview_end");
  });

  it("puts a trailing line of a saved text result in the view", async () => {
    const text = "1. A made-up email line\n".repeat(2_000) + `More results available. Use page_token: "${TOKEN}" to continue.`;
    const result = await materializeOutput(
      "GoogleWorkspace", "search_workspace_emails", {},
      { content: [{ type: "text", text }], isError: false }, 10, tempWorkspace, 20_000,
    );
    expect(result?.result.preview_end).toContain(`page_token: "${TOKEN}"`);
  });

  it("never repeats what the start already shows", async () => {
    const text = "B".repeat(2_500);
    const result = await materializeOutput(
      "pkg1", "tool1", {}, { content: [{ type: "text", text }], isError: false }, 10, tempWorkspace, 1_000,
    );
    const saved = await fs.readFile(path.join(tempWorkspace, result!.result.file_path as string), "utf8");
    expect((result!.result.preview as string).length + (result!.result.preview_end as string).length).toBe(saved.length);
  });

  it("tells the AI to read a value it cannot see rather than guess it", async () => {
    const result = await materializeOutput(
      "pkg1", "tool1", {}, { content: [{ type: "text", text: "C".repeat(30_000) }], isError: false }, 10, tempWorkspace, 20_000,
    );
    expect(result?.result.message).toMatch(/never guess/i);
  });

  it("does not start the end view on the second half of a character pair", async () => {
    // "😀" is two UTF-16 units; one char after them puts the 1,024-char cut on a second half.
    const text = "D".repeat(5_000) + "😀".repeat(600) + "E";
    const result = await materializeOutput(
      "pkg1", "tool1", {}, { content: [{ type: "text", text }], isError: false }, 10, tempWorkspace, 1_000,
    );
    const end = result!.result.preview_end as string;
    expect(end.length).toBe(1_023);
    expect(end.startsWith("😀")).toBe(true);
    const saved = await fs.readFile(path.join(tempWorkspace, result!.result.file_path as string), "utf8");
    expect(saved.endsWith(end)).toBe(true);
  });
});
