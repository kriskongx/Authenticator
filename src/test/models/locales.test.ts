import "mocha";
import { expect } from "chai";

mocha.setup("bdd");

type Messages = Record<
  string,
  { message: string; placeholders?: Record<string, { content: string }> }
>;

const PLACEHOLDER = /\$([A-Za-z0-9_]+)\$/g;

function undeclaredPlaceholders(messages: Messages): string[] {
  return Object.entries(messages)
    .filter(([, entry]) => {
      const refs = [
        ...String(entry.message).matchAll(PLACEHOLDER),
      ].map((match) => match[1].toLowerCase());
      const declared = Object.keys(entry.placeholders || {}).map((key) =>
        key.toLowerCase()
      );
      return refs.some((ref) => !declared.includes(ref));
    })
    .map(([key]) => key);
}

async function loadLocale(name: string): Promise<Messages> {
  const url = chrome.runtime.getURL(`_locales/${name}/messages.json`);
  const response = await fetch(url);
  return (await response.json()) as Messages;
}

describe("locale messages", () => {
  let zh: Messages;
  let en: Messages;

  before(async () => {
    zh = await loadLocale("zh_CN");
    en = await loadLocale("en");
  });

  // Chrome refuses to load the whole extension when a message uses
  // $PLACEHOLDER$ without declaring it, so this has to be a hard check.
  it("declares every placeholder used in zh_CN", () => {
    expect(undeclaredPlaceholders(zh)).to.deep.equal([]);
  });

  it("declares every placeholder used in en", () => {
    expect(undeclaredPlaceholders(en)).to.deep.equal([]);
  });

  it("keeps both locales in sync", () => {
    expect(Object.keys(zh).sort()).to.deep.equal(Object.keys(en).sort());
  });
});
