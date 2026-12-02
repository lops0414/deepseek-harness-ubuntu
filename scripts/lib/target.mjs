// Single source of truth for the target Ubuntu release.
//
// The build always produces an arm64 package for Ubuntu; the exact release
// number only surfaces in a few human-facing strings (the deb control file, the
// README) and in the CI runner label. Keep it here instead of hardcoding it, so
// bumping the target is a one-line change or an env override:
//
//   DSH_UBUNTU_VERSION=26.04 node build.mjs
//
// Nothing in the pipeline validates that the release actually exists - it is a
// label for documentation and the deb description, not a dependency resolver.

export const DEFAULT_UBUNTU_VERSION = '24.04';

export const UBUNTU_VERSION =
  (process.env.DSH_UBUNTU_VERSION || '').trim() || DEFAULT_UBUNTU_VERSION;

/** e.g. "Ubuntu 24.04" - for prose, deb Description fields, log lines. */
export const UBUNTU_LABEL = `Ubuntu ${UBUNTU_VERSION}`;
