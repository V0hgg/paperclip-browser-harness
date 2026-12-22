import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * The user's real Chrome profiles. Paperclip does not share a Chrome process
 * with the browser the user is looking at (Chrome refuses remote debugging on
 * its default data directory), so the bridge boots from a copy of the chosen
 * profile: same cookies, storage, extensions and settings, separate process.
 */
export interface ChromeProfileInfo {
  /** Directory name inside the Chrome user data directory, e.g. "Profile 2". */
  dir: string;
  /** Display name the user sees in Chrome's profile picker, e.g. "Hung". */
  name: string;
  email: string | null;
}

interface LocalStateProfileEntry {
  name?: string;
  user_name?: string;
  gaia_name?: string;
}

interface LocalStateFile {
  profile?: { info_cache?: Record<string, LocalStateProfileEntry> };
}

export function defaultChromeUserDataDir(): string {
  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library", "Application Support", "Google", "Chrome");
  }
  if (process.platform === "win32") {
    return path.join(os.homedir(), "AppData", "Local", "Google", "Chrome", "User Data");
  }
  return path.join(os.homedir(), ".config", "google-chrome");
}

export function listChromeProfiles(userDataDir: string): ChromeProfileInfo[] {
  let state: LocalStateFile;
  try {
    state = JSON.parse(
      fs.readFileSync(path.join(userDataDir, "Local State"), "utf8"),
    ) as LocalStateFile;
  } catch {
    return [];
  }
  const cache = state.profile?.info_cache ?? {};
  return Object.entries(cache).map(([dir, entry]) => ({
    dir,
    name: entry.name?.trim() || entry.gaia_name?.trim() || dir,
    email: entry.user_name?.trim() || null,
  }));
}

/**
 * Matches a profile by directory name ("Profile 2"), display name ("Hung") or
 * the signed-in email address. Matching is case-insensitive.
 */
export function resolveChromeProfile(
  userDataDir: string,
  selector: string,
): ChromeProfileInfo {
  const wanted = selector.trim().toLowerCase();
  const profiles = listChromeProfiles(userDataDir);
  const match = profiles.find(
    (profile) =>
      profile.dir.toLowerCase() === wanted ||
      profile.name.toLowerCase() === wanted ||
      (profile.email ?? "").toLowerCase() === wanted,
  );
  if (match) return match;
  const known = profiles
    .map((profile) => profile.dir + " (" + profile.name + ")")
    .join(", ");
  throw new Error(
    "Chrome profile " +
      selector +
      " was not found. Available profiles: " +
      (known || "none"),
  );
}

/** Storage a browser profile needs to be signed in to the same sites. */
const PROFILE_FILES = [
  "Cookies",
  "Cookies-journal",
  "Preferences",
  "Secure Preferences",
  "Login Data",
  "Login Data-journal",
  "Web Data",
  "Web Data-journal",
  "Network/Cookies",
  "Network/Cookies-journal",
  "Network/Network Persistent State",
];

const PROFILE_DIRECTORIES = [
  "Local Storage",
  "Session Storage",
  "Extensions",
  "Local Extension Settings",
  "Sync Data",
];

function copyIfPresent(source: string, target: string): void {
  if (!fs.existsSync(source)) return;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.copyFileSync(source, target);
}

function copyDirectoryIfPresent(source: string, target: string): void {
  if (!fs.existsSync(source)) return;
  fs.cpSync(source, target, { recursive: true, force: true, dereference: false });
}

/** Where a copy of this profile lives inside the bridge state directory. */
export function profileCopyDir(stateDir: string, profile: ChromeProfileInfo): string {
  const slug = profile.dir.toLowerCase().replace(/[^a-z0-9]+/g, "-");
  return path.join(stateDir, "profiles", slug);
}

export interface ChromeProfileCopy {
  /** User data directory the bridge's Chrome should launch with. */
  userDataDir: string;
  /** Profile directory inside that user data directory. */
  directoryName: string;
  name: string;
  email: string | null;
}

/**
 * Copies the chosen profile into the bridge state directory. Only the files a
 * browser needs to stay signed in and keep its settings are copied; caches and
 * media are left behind so the copy stays small.
 */
export function copyChromeProfile(
  userDataDir: string,
  profile: ChromeProfileInfo,
  stateDir: string,
): ChromeProfileCopy {
  const targetRoot = profileCopyDir(stateDir, profile);
  fs.mkdirSync(targetRoot, { recursive: true });

  copyIfPresent(
    path.join(userDataDir, "Local State"),
    path.join(targetRoot, "Local State"),
  );

  const sourceProfile = path.join(userDataDir, profile.dir);
  const targetProfile = path.join(targetRoot, profile.dir);
  fs.mkdirSync(targetProfile, { recursive: true });

  for (const file of PROFILE_FILES) {
    copyIfPresent(path.join(sourceProfile, file), path.join(targetProfile, file));
  }
  for (const directory of PROFILE_DIRECTORIES) {
    copyDirectoryIfPresent(
      path.join(sourceProfile, directory),
      path.join(targetProfile, directory),
    );
  }

  // The first-run marker and the last-used profile keep Chrome from opening
  // its welcome screen or switching away from the copied profile.
  fs.writeFileSync(path.join(targetRoot, "First Run"), "");
  const localStatePath = path.join(targetRoot, "Local State");
  if (fs.existsSync(localStatePath)) {
    try {
      const state = JSON.parse(fs.readFileSync(localStatePath, "utf8")) as {
        profile?: { last_used?: string };
      };
      state.profile = { ...(state.profile ?? {}), last_used: profile.dir };
      fs.writeFileSync(localStatePath, JSON.stringify(state));
    } catch {
      // A malformed Local State is not worth failing the launch over.
    }
  }

  return {
    userDataDir: targetRoot,
    directoryName: profile.dir,
    name: profile.name,
    email: profile.email,
  };
}
