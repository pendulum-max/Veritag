import { describe, expect, it } from "vitest";
import {
  DEFAULT_LOCALE,
  flattenTranslationKeys,
  getTranslation,
  LOCALE_MESSAGES,
  SUPPORTED_LOCALES,
} from "@/lib/i18n";

describe("#322 i18n locale key parity", () => {
  const referenceKeys = flattenTranslationKeys(
    LOCALE_MESSAGES[DEFAULT_LOCALE] as unknown as Record<string, unknown>,
  );

  it("enforces 100% translation key parity across all supported locale JSON files", () => {
    expect(referenceKeys.length).toBeGreaterThan(0);

    for (const locale of SUPPORTED_LOCALES) {
      const localeKeys = flattenTranslationKeys(
        LOCALE_MESSAGES[locale] as unknown as Record<string, unknown>,
      );
      expect(localeKeys, `Locale '${locale}' keys do not match '${DEFAULT_LOCALE}'`).toEqual(
        referenceKeys,
      );
    }
  });

  it("ensures every translation key resolves to a non-empty string in every locale", () => {
    for (const locale of SUPPORTED_LOCALES) {
      for (const key of referenceKeys) {
        const value = getTranslation(locale, key);
        expect(value, `Missing or empty translation for ${locale}.${key}`).toBeTruthy();
        expect(value).not.toBe(key);
      }
    }
  });
});
