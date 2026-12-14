import { describe, expect, it } from "vitest";

import { assertPasswordPolicy } from "./password";

function reasons(password: string, context: Parameters<typeof assertPasswordPolicy>[1] = {}): string[] {
  try {
    assertPasswordPolicy(password, context);
    return [];
  } catch (error) {
    return (error as { details: { newPassword: string[] } }).details.newPassword;
  }
}

describe("password policy", () => {
  it("accepts short but not guessable passwords", () => {
    for (const ok of ["ram482", "Sita-2083", "blue tiger", "k9x2mq"]) expect(reasons(ok), ok).toEqual([]);
  });

  it("names the one rule each guessable password breaks", () => {
    expect(reasons("ab12")).toEqual(["Use at least 6 characters."]);
    expect(reasons("999999")).toEqual(["Don’t repeat one character (like 999999)."]);
    expect(reasons("123456")).toEqual(["Don’t use a straight run of keys (like 123456 or abcdef)."]);
    expect(reasons("987654")).toEqual(["Don’t use a straight run of keys (like 123456 or abcdef)."]);
    expect(reasons("qwerty")).toEqual(["Don’t use a straight run of keys (like 123456 or abcdef)."]);
    expect(reasons("Password1234")).toEqual(["Too common (like password123). Choose something less predictable."]);
  });

  it("refuses the person's own phone or name", () => {
    expect(reasons("9801234567", { phone: "980-1234567" })).toEqual(["Password must not match your phone number."]);
    expect(reasons("ramesh", { name: "Ramesh" })).toEqual(["Password must not match your name."]);
  });
});
