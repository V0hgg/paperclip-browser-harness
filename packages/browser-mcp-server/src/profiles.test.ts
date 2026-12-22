import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { copyChromeProfile, listChromeProfiles, resolveChromeProfile } from "./profiles.js";

const tempDirs: string[] = [];

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeLocalState(userDataDir: string): void {
  fs.writeFileSync(
    path.join(userDataDir, "Local State"),
    JSON.stringify({
      profile: {
        info_cache: {
          "Profile 2": { name: "Hung", user_name: "vohungzone@gmail.com" },
          "Profile 7": { name: "hunter", user_name: "hunter@silvertiger.ae" },
        },
      },
    }),
  );
}

afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("listChromeProfiles", () => {
  it("reads the named profiles and their email addresses", () => {
    const userDataDir = tempDir("chrome-user-data-");
    writeLocalState(userDataDir);
    expect(listChromeProfiles(userDataDir)).toEqual([
      { dir: "Profile 2", name: "Hung", email: "vohungzone@gmail.com" },
      { dir: "Profile 7", name: "hunter", email: "hunter@silvertiger.ae" },
    ]);
  });

  it("returns no profiles when Chrome has never run", () => {
    expect(listChromeProfiles(tempDir("chrome-empty-"))).toEqual([]);
  });
});

describe("resolveChromeProfile", () => {
  it("matches by display name, directory name and email, ignoring case", () => {
    const userDataDir = tempDir("chrome-user-data-");
    writeLocalState(userDataDir);
    expect(resolveChromeProfile(userDataDir, "hung").dir).toBe("Profile 2");
    expect(resolveChromeProfile(userDataDir, "Profile 7").name).toBe("hunter");
    expect(resolveChromeProfile(userDataDir, "hunter@silvertiger.ae").dir).toBe("Profile 7");
  });

  it("lists the available profiles when the selector is unknown", () => {
    const userDataDir = tempDir("chrome-user-data-");
    writeLocalState(userDataDir);
    expect(() => resolveChromeProfile(userDataDir, "Nobody")).toThrow(/Available profiles: Profile 2 \(Hung\), Profile 7 \(hunter\)/);
  });
});

describe("copyChromeProfile", () => {
  it("copies sign-in state without the cache directories", () => {
    const userDataDir = tempDir("chrome-source-");
    writeLocalState(userDataDir);
    const profileDir = path.join(userDataDir, "Profile 2");
    fs.mkdirSync(path.join(profileDir, "Local Storage", "leveldb"), { recursive: true });
    fs.mkdirSync(path.join(profileDir, "Service Worker", "CacheStorage"), { recursive: true });
    fs.writeFileSync(path.join(profileDir, "Cookies"), "cookies");
    fs.writeFileSync(path.join(profileDir, "Local Storage", "leveldb", "000003.log"), "storage");
    fs.writeFileSync(path.join(profileDir, "Service Worker", "CacheStorage", "blob"), "cache");

    const stateDir = tempDir("bridge-state-");
    const copy = copyChromeProfile(userDataDir, resolveChromeProfile(userDataDir, "Hung"), stateDir);

    expect(copy).toMatchObject({ directoryName: "Profile 2", name: "Hung" });
    expect(fs.readFileSync(path.join(copy.userDataDir, "Profile 2", "Cookies"), "utf8")).toBe("cookies");
    expect(
      fs.existsSync(path.join(copy.userDataDir, "Profile 2", "Local Storage", "leveldb", "000003.log")),
    ).toBe(true);
    expect(fs.existsSync(path.join(copy.userDataDir, "Profile 2", "Service Worker"))).toBe(false);
    const localState = JSON.parse(fs.readFileSync(path.join(copy.userDataDir, "Local State"), "utf8"));
    expect(localState.profile.last_used).toBe("Profile 2");
  });
});
