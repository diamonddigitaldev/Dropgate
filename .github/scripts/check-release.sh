#!/usr/bin/env bash
# Checks that a release is still published, from the commit this run is for:
#
#   bash .github/scripts/check-release.sh <tag>
#
# The release workflow runs it just before it attaches, pushes or stages
# anything, with GH_TOKEN set. A release can be withdrawn while it's being
# built, or its tag moved to another commit and published again. The run for the
# old one then stops here. It only reads.
set -euo pipefail

tag=$1

if ! draft=$(gh api "repos/$GITHUB_REPOSITORY/releases/tags/$tag" --jq .draft) || [ "$draft" != false ]; then
    echo "$tag isn't a published release now, or GitHub couldn't say, so this stops here."
    exit 1
fi
# tags/, as a branch can have the same name.
commit=$(gh api "repos/$GITHUB_REPOSITORY/commits/tags/$tag" --jq .sha)
if [ "$commit" != "$GITHUB_SHA" ]; then
    echo "The tag $tag names $commit now, not this run's commit, $GITHUB_SHA, so this stops here."
    exit 1
fi
echo "$tag is published, from $commit."
