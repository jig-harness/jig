/**
 * The fixture forge's answers to the `query=` argument's GraphQL reads: the
 * pull request's metrics, its first page of commits and reviews, and
 * resolve-conflicts' `EarlierBaseRetarget` query, whose base branch and head
 * commit start-merge.ts's guarded-pass base verification reads from pr view's
 * fixture.
 */
export const QUERY_FIXTURE_CASE = `case "$query" in
  *'query EarlierBaseRetarget'*)
    # start-merge.ts's guarded-pass base verification reads the pull
    # request's base branch and its head commit from the same pr-view
    # fixture pr view serves.
    if [ ! -f "$F/pr-view.json" ]; then
      echo "gh-stub: no pr-view fixture for the retarget query" >&2; exit 1
    fi
    jq -c '{data:{rateLimit:{cost:1,remaining:4999,resetAt:"2026-01-01T00:00:00Z",limit:5000},repository:{pullRequest:{baseRefName:.baseRefName,baseRefOid:.baseRefOid,baseRef:{target:{oid:.baseRef.target.oid}},timelineItems:{nodes:[]}}}}}' "$F/pr-view.json"; exit 0 ;;
  *'number title state additions deletions changedFiles'*)
    emit "$F/metrics-meta.json"; exit 0 ;;
  *'commits(first:100'*)
    emit "$F/metrics-commits.json"; exit 0 ;;
  *'reviews(first:100'*)
    emit "$F/metrics-reviews.json"; exit 0 ;;
esac`;
