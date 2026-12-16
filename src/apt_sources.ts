/**
 * apt-get options that scope a command to a single source list file,
 * ignoring every other configured repository.
 *
 * Used for `apt-get update` after this action has added its own repository:
 * unrelated repositories baked into the GitHub runner images (e.g.
 * packages.microsoft.com) can return transient 403/5xx responses and fail an
 * unscoped update, breaking compiler installs that never needed them.
 *
 * `Dir::Etc::SourceList` is resolved relative to `/etc/apt`; pointing
 * `Dir::Etc::SourceParts` at a non-existent entry ("-") suppresses loading
 * of all other source files.
 */
export function scopedSourceListOptions(sourceListFile: string): string[] {
  return [
    "-o",
    `Dir::Etc::SourceList=sources.list.d/${sourceListFile}`,
    "-o",
    "Dir::Etc::SourceParts=-",
    // Without this, apt's post-update cleanup deletes every index that does
    // not belong to the scoped source - including the distro indexes a full
    // update just fetched. The install then sees only this repository plus
    // dpkg's installed-package state.
    "-o",
    "APT::Get::List-Cleanup=0",
  ];
}

/**
 * Whether captured apt-get output indicates that fetching an index from the
 * given repository host failed. Distinguishes failures of the repository the
 * installer needs from failures of unrelated repositories baked into the
 * runner image.
 */
export function indexFetchFailed(
  output: string,
  repositoryHost: string,
): boolean {
  // Match per line: a "Hit:" success line for this host must not combine
  // with an unrelated repository's "Failed to fetch" line elsewhere in the
  // output to produce a false positive.
  return output
    .split("\n")
    .some(
      (line) =>
        line.includes("Failed to fetch") && line.includes(repositoryHost),
    );
}
