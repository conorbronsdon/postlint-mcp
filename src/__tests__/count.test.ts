import { describe, it, expect } from "vitest";
import twitter from "twitter-text";
import { PLACEHOLDER_STANDIN, blueskyAppText, byteLength, graphemeLength, toUnits } from "../count.js";

const findUrls = (text: string) => toUnits(text, "x").filter((u) => u.kind === "url");
const cost = (text: string, mode: Parameters<typeof toUnits>[1]) =>
  toUnits(text, mode).reduce((n, u) => n + u.cost, 0);
const weightedLength = (text: string) => cost(text, "x");

const FAMILY = "\u{1F468}‍\u{1F469}‍\u{1F467}‍\u{1F466}"; // 👨‍👩‍👧‍👦
const FLAG_US = "\u{1F1FA}\u{1F1F8}"; // 🇺🇸
const E_COMBINING = "e\u0301"; // e + U+0301 combining acute
const E_PRECOMPOSED = "\u00E9"; // the single-code-point form

describe("graphemeLength", () => {
  it("counts a four-person ZWJ family emoji as one", () => {
    expect(FAMILY.length).toBe(11);
    expect(graphemeLength(FAMILY)).toBe(1);
  });

  it("counts a regional-indicator flag pair as one", () => {
    expect(FLAG_US.length).toBe(4);
    expect(graphemeLength(FLAG_US)).toBe(1);
  });

  it("counts a base character plus a combining accent as one", () => {
    expect(E_COMBINING.length).toBe(2);
    expect(graphemeLength(E_COMBINING)).toBe(1);
    expect(graphemeLength(E_PRECOMPOSED)).toBe(1);
  });

  it("counts a skin-tone modified emoji as one", () => {
    expect(graphemeLength("\u{1F44B}\u{1F3FD}")).toBe(1); // 👋🏽
  });

  it("counts CJK characters one per character", () => {
    expect(graphemeLength("日本語のテキスト")).toBe(8);
  });

  it("counts an empty string as zero", () => {
    expect(graphemeLength("")).toBe(0);
  });
});

describe("weightedLength (X)", () => {
  it("bills Latin text at one per character", () => {
    expect(weightedLength("Hello world")).toBe(11);
  });

  it("bills CJK at two per character", () => {
    expect(weightedLength("日本語")).toBe(6);
  });

  it("bills an emoji sequence as one unit of two, not two per code point", () => {
    expect(weightedLength(FAMILY)).toBe(2);
  });

  it("bills a flag as two, not four", () => {
    expect(weightedLength(FLAG_US)).toBe(2);
  });

  it("bills a keycap or emoji-presentation ©/® as an emoji of two, though its base is light", () => {
    // Digits, #, *, © and ® sit in the light range, so the base code point
    // alone would bill these at 1. With the keycap mark or the emoji selector
    // they are emoji, and an emoji costs 2.
    expect(weightedLength("1\uFE0F\u20E3")).toBe(2);
    expect(weightedLength("#\uFE0F\u20E3")).toBe(2);
    expect(weightedLength("*\u20E3")).toBe(2);
    expect(weightedLength("\u00A9\uFE0F")).toBe(2);
    expect(weightedLength("\u00AE\uFE0F")).toBe(2);
  });

  it("keeps a bare digit, #, © or ® at one when it is plain text", () => {
    expect(weightedLength("1#*")).toBe(3);
    expect(weightedLength("\u00A9 2026 \u00AE")).toBe(8);
  });

  it("bills Cyrillic and Greek at one, since both sit in the light ranges", () => {
    expect(weightedLength("привет")).toBe(6);
    expect(weightedLength("γειά")).toBe(4);
  });

  it("normalizes to NFC so a decomposed accent bills the same as a precomposed one", () => {
    expect(weightedLength(E_COMBINING)).toBe(weightedLength(E_PRECOMPOSED));
    expect(weightedLength(E_COMBINING)).toBe(1);
  });

  it("bills combining vowel signs in Hindi, Thai, and pointed Hebrew one each", () => {
    // Each of these is fewer clusters than code points. Counting clusters
    // passed a Thai post at 231 that X measures at 311.
    expect(weightedLength("नमस्ते")).toBe(6);
    expect(weightedLength("สวัสดีครับ")).toBe(10);
    expect(weightedLength("שָׁלוֹם")).toBe(7);
  });

  it("bills an emoji sequence newer than twitter-text's emoji list at two", () => {
    expect(weightedLength("\u{1FAF1}\u{1F3FD}\u200D\u{1FAF2}\u{1F3FF}")).toBe(2);
  });

  // From twitter-text's conformance/validate.yml, WeightedTweetsWithDiscountedEmojiCounterTest
  // and UnicodeDirectionalMarkerCounterTest.
  it.each([
    ["CJK normalization", "A\uFB2C", 4],
    ["64-character domain is not a link", "randomurl".repeat(6) + "randomurls.com", 68],
    ["directional marks", "\u2066\u202Ahttp://foobar.\u067E\u0627\u06A9\u0633\u062A\u0627\u0646/\u202C\u2069", 31],
  ])("matches the published conformance case: %s", (_name, text, expected) => {
    expect(weightedLength(text)).toBe(expected);
  });

  it("agrees with twitter-text on mixed scripts, links, and emoji", () => {
    const parts = [
      "hello ", "नमस्ते", "สวัสดี", "日本", "각", "が", FAMILY, FLAG_US, "1\uFE0F\u20E3", E_COMBINING,
      "https://a.co/x", " example.agency ", "t.co/abc", "$TVI.CA ", "@a@b.social ", "…", "\n", ")",
    ];
    for (const a of parts) for (const b of parts) for (const c of parts) {
      const text = a + b + c;
      expect(weightedLength(text), text).toBe(twitter.parseTweet(text).weightedLength);
    }
  });
});

describe("findUrls", () => {
  it("finds URLs with a scheme regardless of length", () => {
    const urls = findUrls("see https://example.com/a/very/long/path?q=1 ok");
    expect(urls.map((u) => u.text)).toEqual(["https://example.com/a/very/long/path?q=1"]);
  });

  it("finds www-prefixed and bare known-TLD domains", () => {
    expect(findUrls("go to www.example.com now").map((u) => u.text)).toEqual([
      "www.example.com",
    ]);
    expect(findUrls("go to example.dev/docs now").map((u) => u.text)).toEqual([
      "example.dev/docs",
    ]);
  });

  it("leaves sentence punctuation out of the match", () => {
    expect(findUrls("read https://example.com.").map((u) => u.text)).toEqual([
      "https://example.com",
    ]);
    expect(findUrls("read (https://example.com), then").map((u) => u.text)).toEqual([
      "https://example.com",
    ]);
  });

  it("does not treat a fediverse handle's domain as a link", () => {
    expect(findUrls("hi @user@mastodon.social")).toEqual([]);
  });

  it("does not treat an email domain as a link", () => {
    expect(findUrls("write to someone@example.com")).toEqual([]);
  });

  it("does not treat an unknown TLD as a link", () => {
    expect(findUrls("the file is notes.txt")).toEqual([]);
  });

  // Expected values from twitter-text's conformance/extract.yml.
  it("finds a bare domain on any real TLD, and stops where X stops", () => {
    const texts = (t: string) => findUrls(t).map((u) => u.text);
    expect(texts("see acme.agency and foo.store")).toEqual(["acme.agency", "foo.store"]);
    expect(texts("text http://en.wikipedia.org/wiki/Primer_(film)")).toEqual([
      "http://en.wikipedia.org/wiki/Primer_(film)",
    ]);
    expect(texts("これは日本語です。example.com/path/index.html中国語example.com/path한국")).toEqual([
      "example.com/path/index.html",
      "example.com/path",
    ]);
  });

  it("does not link a cashtag, a hashtag, or a host with no real TLD", () => {
    expect(findUrls("$TVI.CA $RBS.CA #test.com http://no-tld john.doe.gov@mail.com")).toEqual([]);
  });

  it("prices a [URL] placeholder as a real link and flags it as estimated", () => {
    const urls = findUrls("new episode [URL]");
    expect(urls).toHaveLength(1);
    expect(urls[0]!.text).toBe("[URL]");
    expect(urls[0]!.placeholder).toBe(true);
  });

  it("does not flag a real link as a placeholder", () => {
    expect(findUrls("new episode https://example.com")[0]!.placeholder).toBeUndefined();
  });

  it("finds every link in a multi-link post", () => {
    const urls = findUrls("a https://one.com b https://two.com c [URL]");
    expect(urls).toHaveLength(3);
  });
});

describe("Mastodon units", () => {
  const mastodon = (text: string) => cost(text, "mastodon");

  it("discounts a link only when it has a scheme", () => {
    // StatusLengthValidator passes extract_url_without_protocol: false.
    const path = "example.com/" + "z".repeat(60);
    expect(mastodon(`https://${path}`)).toBe(23);
    expect(mastodon(path)).toBe(path.length);
    expect(mastodon("a.co")).toBe(4);
  });

  it("keeps balanced parentheses and non-Latin paths inside the link", () => {
    expect(mastodon("http://en.wikipedia.org/wiki/Primer_(film).")).toBe(24);
    expect(mastodon("(https://example.com/x)")).toBe(25);
    expect(mastodon("https://ja.wikipedia.org/wiki/日本語")).toBe(23);
  });

  it("charges a remote mention for its username, dots and hyphens included", () => {
    expect(mastodon("hi @user@example.social")).toBe(8);
    expect(mastodon("hi @first.last@example.social")).toBe(14);
    expect(mastodon("hi @user")).toBe(8);
  });

  it("does not split a link that contains a handle", () => {
    expect(mastodon("https://example.social/@user@example.com")).toBe(23);
  });
});

describe("placeholders", () => {
  it("prices the documented spellings as a link, case-insensitively", () => {
    for (const p of ["[URL]", "[url]", "[LINK]", "[YOUTUBE URL]", "[SUBSTACK URL]"]) {
      expect(cost(`a ${p} b`, "plain")).toBe(4 + PLACEHOLDER_STANDIN.length);
      expect(cost(`a ${p} b`, "x")).toBe(4 + 23);
    }
  });

  it("leaves unrelated bracketed text alone", () => {
    expect(cost("a [note] b", "plain")).toBe(10);
  });
});

describe("byteLength", () => {
  it("counts UTF-8 bytes, not characters", () => {
    expect(byteLength("abc")).toBe(3);
    expect(byteLength("日")).toBe(3);
    expect(byteLength(FAMILY)).toBe(25);
  });
});

describe("blueskyAppText", () => {
  // Expected values follow toShortUrl in bluesky-social/social-app.
  it.each([
    ["see https://example.com/podcast/64", "see example.com/podcast/64"],
    ["https://example.com/", "example.com"],
    ["https://example.com/123456789012345", "example.com/123456789012..."],
    ["https://example.com/12345678901234", "example.com/12345678901234"],
    ["https://www.example.com/a?b=c#d", "www.example.com/a?b=c#d"],
    ["(https://example.com/x), then", "(example.com/x), then"],
    ["read https://example.com/x.", "read example.com/x."],
  ])("shortens %s", (text, expected) => {
    expect(blueskyAppText(text)).toBe(expected);
  });

  it("leaves alone what the app does not detect as a scheme link", () => {
    for (const t of ["example.com/a/very/long/path/here", "日本https://example.com/a/very/long/path"]) {
      expect(blueskyAppText(t)).toBe(t);
    }
  });
});
