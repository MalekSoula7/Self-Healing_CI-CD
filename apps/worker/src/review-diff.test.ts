import { MAX_REVIEW_DIFF_CHARS } from "@pipeheal/db";
import { buildChange, type FileState } from "@pipeheal/policy";
import { describe, expect, it } from "vitest";
import { reviewDiff } from "./review-diff";

const text = (content: string): FileState => ({ kind: "text", content, mode: "100644" });
const change = (path: string, before: string | null, after: string) =>
  buildChange({ path, old: before === null ? { kind: "absent" } : text(before), new: text(after) });

describe("reviewDiff (D23)", () => {
  it("shows every change as unified diff text, new files included", () => {
    const review = reviewDiff([
      change("src/sum.ts", "a - b\n", "a + b\n"),
      change("src/new.ts", null, "export {};\n"),
    ]);

    expect(review).toEqual({
      ok: true,
      text: [
        "--- a/src/sum.ts",
        "+++ b/src/sum.ts",
        // splitLines: a final "\n" leaves an empty last line.
        "@@ -1,2 +1,2 @@",
        "-a - b",
        "+a + b",
        " ",
        "--- /dev/null",
        "+++ b/src/new.ts",
        "@@ -0,0 +1,2 @@",
        "+export {};",
        "+",
        "",
      ].join("\n"),
    });
  });

  it("redacts secrets in the lines around the change", () => {
    const key = "AKIAABCDEFGHIJKLMNOP";
    const review = reviewDiff([
      change("src/a.ts", `k = "${key}"\nx = 1\n`, `k = "${key}"\nx = 2\n`),
    ]);

    expect(review.ok).toBe(true);
    expect(review.ok && review.text).not.toContain(key);
  });

  it("refuses a change that adds something that looks like a secret", () => {
    const review = reviewDiff([change("src/a.ts", "x = 1\n", 'x = "AKIAABCDEFGHIJKLMNOP"\n')]);

    expect(review).toEqual({
      ok: false,
      reason: "the fix adds text that looks like a secret, so it can't be shown for approval",
    });
  });

  it("refuses a change too large to show whole", () => {
    const long = `${"x".repeat(MAX_REVIEW_DIFF_CHARS)}\n`;
    const review = reviewDiff([change("src/a.ts", "x\n", long)]);

    expect(review).toEqual({
      ok: false,
      reason: "the fix is too large to show whole for approval",
    });
  });

  it("refuses an empty change", () => {
    expect(reviewDiff([])).toEqual({ ok: false, reason: "the fix changes nothing" });
  });

  // P5.8 re-check M1: a redaction in one line must never swallow an added line.
  describe("redacts each line on its own", () => {
    const shows = (review: ReturnType<typeof reviewDiff>, line: string) =>
      review.ok && review.text.split("\n").includes(line);

    it("keeps later files' added lines after a private key's armor in a context line", () => {
      const fixture = "const pem = `-----BEGIN RSA PRIVATE KEY-----\nMIIB\n`;\nx = 1\n";
      const review = reviewDiff([
        change("src/fixture.ts", fixture, fixture.replace("x = 1", "x = 2")),
        change("src/z.ts", "a\n", "a\nrun();\n"),
      ]);

      expect(shows(review, "+x = 2")).toBe(true);
      expect(shows(review, "+run();")).toBe(true);
      expect(review.ok && review.text).not.toContain("MIIB\n+");
    });

    it("never lets a context line's redaction reach into the next added line", () => {
      const review = reviewDiff([change("src/a.ts", "token =\nold()\n", "token =\nsend()\n")]);

      expect(shows(review, "+send()")).toBe(true);
    });

    it("shows an added line exactly, or refuses the fix", () => {
      const line = "Zq8xR2vLp0Tn4WcY7bHs1KdE9fGm3Aj";
      const review = reviewDiff([change("src/a.ts", "x\n", `${line}\n`)]);

      expect(review.ok ? shows(review, `+${line}`) : review.reason).toBeTruthy();
    });
  });

  // P5.8 re-check M2: what is shown reads as what runs.
  describe("hidden characters", () => {
    it.each([
      ["a line separator", "ok(); fetch(x);"],
      ["a bidi override", "if (admin) {‮ } ⁦"],
      ["a zero-width space", "co​nst"],
      ["a mid-line carriage return", "ok();\rfetch(x);"],
      ["a tag character", "x\u{E0041}"],
      ["a Hangul filler in an identifier", "const { timeout, ㅤ } = req.query;"],
      ["a Hangul choseong filler", "exec([cmd, ᅟ]);"],
      ["a Hangul jungseong filler", "xᅠ"],
      ["a halfwidth Hangul filler", "xﾠ"],
      ["a combining grapheme joiner", "x͏"],
      ["a braille blank", "x⠀"],
      ["an interlinear annotation", "x￹y￻"],
      ["a musical formatting character", "x\u{1D173}"],
      ["a variation selector", "x️"],
      ["a supplementary variation selector", "x\u{E0100}"],
    ])("refuses %s in an added line", (_name, added) => {
      expect(reviewDiff([change("src/a.ts", "x\n", `${added}\n`)])).toEqual({
        ok: false,
        reason:
          "the fix adds invisible or direction-changing characters, so it can't be shown as it is",
      });
    });

    it("shows them as escapes in the lines around the change", () => {
      const review = reviewDiff([change("src/a.ts", "a​b\nx\n", "a​b\ny\n")]);

      expect(review.ok && review.text).toContain(" a⟦U+200B⟧b");
    });

    it("shows a CRLF file's lines without their line ending", () => {
      const review = reviewDiff([change("src/a.ts", "a\r\nx\r\n", "a\r\ny\r\n")]);

      expect(review.ok && review.text).toContain("\n+y\n");
      expect(review.ok && review.text).not.toContain("\r");
    });
  });
});
