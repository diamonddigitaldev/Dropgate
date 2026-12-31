#!/usr/bin/env bash
# Checks that this run's release is still published, from this run's commit:
#
#   bash .github/scripts/check-release.sh <tag>
#
# The release workflow runs it just before it attaches, pushes or stages
# anything, with GH_TOKEN set. A release can be withdrawn or deleted while it's
# being built, and published again, from the same commit or another. The run for
# the old one then stops here. It only reads.
set -euo pipefail

tag=$1

# Asks GitHub up to three times, so a passing failure doesn't stop a release.
# gh prints a failure's answer too, so only a good one is passed on.
ask() {
    local answer wait
    for wait in 2 5 0; do
        if answer=$(gh api "repos/$GITHUB_REPOSITORY/$1" --jq "$2"); then echo "$answer"; return; fi
        sleep "$wait"
    done
    return 1
}

# The release that started this run. One deleted and made again has another ID.
# It's made a string, as Node can print a number with colour codes.
id=$(node -p 'String(require(process.env.GITHUB_EVENT_PATH).release.id)')

# GitHub gives a draft no answer here.
if ! now=$(ask "releases/tags/$tag" .id); then
    echo "$tag isn't a published release now, or GitHub couldn't say, so this stops here."
    exit 1
fi
if [ "$now" != "$id" ]; then
    echo "$tag is another release now, $now and not this run's $id, so this stops here."
    exit 1
fi
# tags/, as a branch can have the same name.
if ! commit=$(ask "commits/tags/$tag" .sha); then
    echo "GitHub couldn't give the commit $tag names, so this stops here."
    exit 1
fi
if [ "$commit" != "$GITHUB_SHA" ]; then
    echo "The tag $tag names $commit now, not this run's commit, $GITHUB_SHA, so this stops here."
    exit 1
fi
echo "$tag is published, from $commit."
