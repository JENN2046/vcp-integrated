#!/usr/bin/env bash
# Build a Git three-way preview from local, already-fetched objects.
set -euo pipefail

if [[ $# != 6 || ( $1 != server && $1 != desktop ) ]]; then
    echo "Usage: $0 server|desktop LOCAL_REF UPSTREAM_REPO BASE_SHA TARGET_SHA NEW_PREVIEW_DIR" >&2
    exit 2
fi

component=$1
local_ref=$2
upstream=$3
base=$4
target=$5
preview=$6
root=$(cd "$(dirname "$0")/.." && pwd)

if [[ ! $base =~ ^[0-9a-f]{40}$ || ! $target =~ ^[0-9a-f]{40}$ || $base = "$target" ]]; then
    echo 'Pass distinct, full upstream commit IDs.' >&2
    exit 2
fi
for revision in "$base" "$target"; do
    [[ $(git --no-lazy-fetch -C "$upstream" cat-file -t "$revision") = commit ]]
done
if ! git --no-lazy-fetch -C "$upstream" merge-base --is-ancestor "$base" "$target"; then
    echo 'The upstream base must be an ancestor of the target.' >&2
    exit 2
fi
local_commit=$(git -C "$root" rev-parse --verify --end-of-options "$local_ref^{commit}")
local_objects=$(git -C "$root" rev-parse --path-format=absolute --git-path objects)
upstream_objects=$(git -C "$upstream" rev-parse --path-format=absolute --git-path objects)

# Keep the preview private and leave both source worktrees, indexes and refs alone.
umask 077
mkdir -- "$preview"
git init -q --bare --object-format=sha1 -- "$preview"
printf '%s\n' "$local_objects" "$upstream_objects" > "$preview/objects/info/alternates"

preview_git() {
    git --no-lazy-fetch --git-dir="$preview" "$@"
}

prefix_tree() {
    local host_tree apps_tree
    host_tree=$(preview_git rev-parse "$1^{tree}")
    apps_tree=$(printf '040000 tree %s\t%s\n' "$host_tree" "$component" | preview_git mktree)
    printf '040000 tree %s\tapps\n' "$apps_tree" | preview_git mktree
}

base_tree=$(prefix_tree "$base")
target_tree=$(prefix_tree "$target")
# merge-tree needs commits for the two sides. These refs exist only in the preview.
target_parent=$(preview_git -c user.name='VCP preview' -c user.email='vcp-preview@localhost' \
    commit-tree "$base_tree" -m "Upstream base $base")
target_commit=$(preview_git -c user.name='VCP preview' -c user.email='vcp-preview@localhost' \
    commit-tree "$target_tree" -p "$target_parent" -m "Upstream target $target")
preview_git update-ref refs/preview/local "$local_commit"
preview_git update-ref refs/preview/upstream-base "$target_parent"
preview_git update-ref refs/preview/upstream-target "$target_commit"

# Keep path identity stable across imports with deliberate omissions and relocations.
status=0
preview_git merge-tree -Xno-renames --write-tree --merge-base="$base_tree" --name-only -z \
    refs/preview/local refs/preview/upstream-target > "$preview/merge-result.z" || status=$?
if (( status > 1 )); then
    echo 'Git could not produce a preview. Check Git support for --merge-base and local blob availability.' >&2
    exit "$status"
fi
{
    IFS= read -r -d '' merged_tree
    if (( status == 1 )); then
        while IFS= read -r -d '' path && [[ -n $path ]]; do
            printf '%s\0' "$path"
        done
    fi
} < "$preview/merge-result.z" > "$preview/conflicts.z"
preview_git update-ref refs/preview/result "$merged_tree"
printf 'Preview %s (Git merge status %d)\n' "$merged_tree" "$status"
printf 'Inspect %s/conflicts.z before selecting paths.\n' "$preview"
