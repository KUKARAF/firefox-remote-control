// SPDX-License-Identifier: AGPL-3.0-or-later
// Rules that decide whether a field or a value is secret. Shared by the page tree
// (read_page, find, form_input) and the workflow recorder. Classic script.

(() => {
  "use strict";
  if (globalThis.__rcRecorderRules) return;

  // Autofill field names of the WHATWG HTML standard whose values are secret: the two
  // passwords, one-time codes and everything about a payment card. An autocomplete value
  // is a list ("section-x billing cc-number", "current-password webauthn"), so each token
  // is looked at. Any other "cc-" token is taken to be card data too.
  const SECRET_AUTOFILL = new Set([
    "current-password", "new-password", "one-time-code",
    "cc-name", "cc-given-name", "cc-additional-name", "cc-family-name", "cc-number", "cc-exp",
    "cc-exp-month", "cc-exp-year", "cc-csc", "cc-type",
  ]);

  function hasSecretAutofill(value) {
    return String(value ?? "").toLowerCase().split(/[\t\n\f\r ]+/)
      .some((token) => SECRET_AUTOFILL.has(token) || /^cc-./.test(token));
  }

  // What names and labels say about secret fields. They are matched against plain
  // lower-case words, so "cardNumber", "card_number" and "Card number" read alike.
  const SECRET_WORDINGS = [
    // Passwords and passphrases.
    /pass ?(word|wd|code|phrase)/, /\b(pass|pwd|passwd|pw)\b/,
    // Passwords in some other languages.
    /passwort|kennwort|contrase|clave secreta|mot ?de ?passe|senha|has[lł]o|wachtwoord|lösenord|парол|密码|密碼|パスワード/,
    // One-time and recovery codes.
    /\b(otp|totp|mfa|2fa|tan)\b/, /one ?time/,
    /\b(verification|security|auth|authentication|authenticator|sms|recovery|backup|confirmation|login) ?(code|key|token)s?\b/,
    // Payment cards.
    /\b(cvv|cvc|csc|cvn)2?\b/, /\b(card|cc) ?(num|number|no|nr|holder|exp\w*|code|pan)\b/,
    /\b(credit|debit|payment) ?card\b/, /\bexp(iry|iration|ires)?\b/, /\bexp ?(date|month|year|mm|yy)\b/,
    // Bank and identity numbers.
    /\biban\b/, /\b(account|acct|routing|sort) ?(num|number|no|nr|code)\b/,
    /\b(ssn|pesel)\b/, /social ?security/, /\b(passport|national id|tax id) ?(num|number|no|nr)?\b/,
    // Keys and tokens.
    /\b(pin|pin ?code|cvv|secret|token)\b/, /\bpin ?(code|number)\b/, /\b(api|secret|private|access) ?key\b/,
    /client ?secret/, /\b(seed|recovery) ?phrase\b/, /\bmnemonic\b/,
  ];

  /** "cardNumber", "user_pwd" and "cc-num" become separate lower-case words. */
  function plainWords(text) {
    return String(text ?? "").slice(0, 500)
      .replace(/([\p{Ll}\d])(\p{Lu})/gu, "$1 $2")
      .replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, "$1 $2")
      .toLowerCase()
      .replace(/[_\-.:/[\]()*]+/g, " ")
      .replace(/\s+/g, " ");
  }

  /** Decides from field metadata alone (no value) whether a field is secret. */
  function isSensitiveDescriptor(field) {
    const type = String(field.type ?? "").toLowerCase();
    if (type === "password" || type === "hidden") return true;
    if (hasSecretAutofill(field.autocomplete)) return true;
    // A row of one-digit boxes is the usual shape of a split one-time code.
    const numeric = field.inputMode === "numeric" || type === "tel" || type === "number";
    if (field.maxLength === 1 && numeric) return true;
    return [field.name, field.id, field.placeholder, field.ariaLabel, field.title, field.label]
      .some((text) => {
        if (!text) return false;
        const words = plainWords(text);
        return SECRET_WORDINGS.some((wording) => wording.test(words));
      });
  }

  /** The check digit rule of payment card numbers. */
  function passesLuhn(digits) {
    let sum = 0;
    let double = false;
    for (let i = digits.length - 1; i >= 0; i--) {
      let n = digits.charCodeAt(i) - 48;
      if (double) n = n > 4 ? n * 2 - 9 : n * 2;
      sum += n;
      double = !double;
    }
    return sum % 10 === 0;
  }

  /** ISO 7064 mod 97-10, the check of an IBAN. */
  function isIban(candidate) {
    const compact = candidate.replace(/ /g, "");
    if (compact.length < 15 || compact.length > 34) return false;
    let rest = 0;
    for (const char of compact.slice(4) + compact.slice(0, 4)) {
      const value = parseInt(char, 36);
      rest = (rest * (value > 9 ? 100 : 10) + value) % 97;
    }
    return rest === 1;
  }

  const SECRET_SHAPES = [
    /\b\d{3}-\d{2}-\d{4}\b/, // US social security number
    /\b(sk|pk|rk)[-_](live_|test_|proj-)?[A-Za-z0-9_-]{16,}/, // API keys of the "sk-..." family
    /\b(gh[pousr]_|github_pat_|glpat-|xox[abprs]-)[A-Za-z0-9_-]{16,}/, // forge and chat tokens
    /\bAKIA[0-9A-Z]{16}\b/, // AWS access key id
    /\bAIza[0-9A-Za-z_-]{30,}/, // Google API key
    /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\./, // JSON web token
    /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
    /^\s*\d{6,8}\s*$/, // a bare one-time code
  ];

  /** Catches secrets typed into fields that do not announce themselves. */
  function looksSensitiveValue(value) {
    const text = String(value ?? "").slice(0, 20000);
    for (const run of text.match(/\d(?:[ -]?\d){12,18}/g) ?? []) {
      if (passesLuhn(run.replace(/\D/g, ""))) return true;
    }
    for (const run of text.match(/\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,3})?\b/g) ?? []) {
      if (isIban(run)) return true;
    }
    return SECRET_SHAPES.some((shape) => shape.test(text));
  }

  globalThis.__rcRecorderRules = { isSensitiveDescriptor, looksSensitiveValue, passesLuhn, isIban };
})();
