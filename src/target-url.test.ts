import { describe, expect, it } from "vitest";
import { explainNetworkFailure, normalizeTargetUrl, sameEnvironment } from "./target-url.js";

describe("normalizeTargetUrl", () => {
  it("takes the client address", () => {
    expect(normalizeTargetUrl("http://localhost/PROJECT_OOTB35/Client/")).toBe("http://localhost/PROJECT_OOTB35");
    expect(normalizeTargetUrl("https://aras.example.com/prod/Client/default.aspx?x=1#y")).toBe("https://aras.example.com/prod");
  });
  it("takes the server page and the plain address", () => {
    expect(normalizeTargetUrl("http://h/P/Server/InnovatorServer.aspx")).toBe("http://h/P");
    expect(normalizeTargetUrl("http://h/P/Server/")).toBe("http://h/P");
    expect(normalizeTargetUrl(" http://h:8080/InnovatorServer/ ")).toBe("http://h:8080/InnovatorServer");
    expect(normalizeTargetUrl("http://h")).toBe("http://h");
  });
  it("refuses an address without a scheme", () => {
    expect(() => normalizeTargetUrl("h/P")).toThrow(/http/);
    expect(() => normalizeTargetUrl("")).toThrow(/http/);
  });
});

describe("sameEnvironment", () => {
  it("ignores case and a trailing slash", () => {
    expect(sameEnvironment({ url: "http://H/P/", database: "Db" }, { url: "http://h/p", database: "db" })).toBe(true);
    expect(sameEnvironment({ url: "http://h/p", database: "a" }, { url: "http://h/p", database: "b" })).toBe(false);
    expect(sameEnvironment({ url: "http://h/p", database: "a" }, { url: "http://other/p", database: "a" })).toBe(false);
  });
});

describe("explainNetworkFailure", () => {
  it("adds a hint to a failed fetch only", () => {
    expect(explainNetworkFailure("TypeError: Failed to fetch", "http://t/P")).toMatch(/OAuthServer/);
    expect(explainNetworkFailure("System.Net.Http.HttpRequestException: An error occurred while sending the request.", "http://t/P")).toMatch(/OAuthServer/);
    expect(explainNetworkFailure("invalid_grant: wrong password", "http://t/P")).toBe("invalid_grant: wrong password");
  });
});
