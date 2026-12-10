#!/bin/bash
# The owner's one-time setup of the release run, in the Terminal app: bash release/setup-github.sh
# It stores the release's signing secrets in the repo's release environment and sets the repo's release settings.
# Each secret goes from its file (or from a prompt that doesn't echo) straight to gh's stdin: nothing is printed,
# logged or written anywhere else. Run it again any time: it sets the same values again.
#   DEVELOPER_ID_P12, DEVELOPER_ID_P12_PASSWORD  the Developer ID Application and Installer identities, one .p12
#   NOTARY_KEY, NOTARY_KEY_ID, NOTARY_ISSUER     the App Store Connect API key (.p8) that notarizes
#   SPARKLE_ED_KEY                               Sparkle's private EdDSA key (generate_keys -x FILE)
#   DEVELOPER_ID_PROFILE                         the app's Developer ID provisioning profile, with Keychain Sharing:
#                                                in developer.apple.com, Identifiers: is.seams.taskbox with Keychain
#                                                Sharing on; Profiles: Developer ID, for it; download the .provisionprofile
# Settings: the release environment needs your approval (admins can't skip it) and runs only from v* tags;
# GitHub Pages is published by the release run (the appcast), from v* tags; main takes changes only by PR, with
# CI passing, and is never force-pushed or deleted.
set -euo pipefail
REPO=seams-is/taskbox
gh auth status > /dev/null 2>&1 || { echo "gh isn't logged in: run gh auth login, then this again."; exit 1; }
me=$(gh api user --jq .id)

ask_file() {
  local f
  read -r -p "$1: " f
  f=${f/#\~/$HOME}
  [ -f "$f" ] || { echo "no file at $f"; exit 1; }
  printf '%s' "$f"
}
ask_secret() {
  local v
  read -r -s -p "$1 (not shown): " v
  echo >&2
  [ -n "$v" ] || { echo "nothing typed"; exit 1; }
  printf '%s' "$v"
}
put() { gh secret set "$1" --env release --repo "$REPO" > /dev/null && echo "set $1"; }

echo "The release environment's secrets for $REPO."
p12=$(ask_file "Path to the .p12 holding both Developer ID identities (Application and Installer)")
/usr/bin/base64 -i "$p12" | put DEVELOPER_ID_P12
ask_secret "The .p12's password" | put DEVELOPER_ID_P12_PASSWORD
p8=$(ask_file "Path to the App Store Connect API key (AuthKey_XXXX.p8)")
put NOTARY_KEY < "$p8"
read -r -p "Its Key ID: " kid
printf '%s' "$kid" | put NOTARY_KEY_ID
read -r -p "Its Issuer ID: " iss
printf '%s' "$iss" | put NOTARY_ISSUER
ed=$(ask_file "Path to Sparkle's private key (made with: generate_keys -x FILE)")
put SPARKLE_ED_KEY < "$ed"
prof=$(ask_file "Path to the app's Developer ID provisioning profile (is.seams.taskbox, Keychain Sharing; a .provisionprofile)")
/usr/bin/base64 -i "$prof" | put DEVELOPER_ID_PROFILE

echo "Settings."
# The release environment: your approval, which admins can't skip, and only from v* tags.
gh api -X PUT "repos/$REPO/environments/release" --input - > /dev/null <<EOF
{"wait_timer":0,"prevent_self_review":false,"reviewers":[{"type":"User","id":$me}],"can_admins_bypass":false,"deployment_branch_policy":{"protected_branches":false,"custom_branch_policies":true}}
EOF
tag_only() {
  gh api "repos/$REPO/environments/$1/deployment-branch-policies" --jq '.branch_policies[] | select(.type == "tag" and .name == "v*") | .id' | grep -q . ||
    gh api -X POST "repos/$REPO/environments/$1/deployment-branch-policies" -f name='v*' -f type=tag > /dev/null
}
tag_only release
echo "set the release environment: your approval, no admin bypass, v* tags only"
# GitHub Pages, published by the release run's pages job: the appcast at https://seams-is.github.io/taskbox/appcast.xml.
gh api "repos/$REPO/pages" > /dev/null 2>&1 || gh api -X POST "repos/$REPO/pages" -f build_type=workflow > /dev/null
gh api -X PUT "repos/$REPO/pages" -f build_type=workflow > /dev/null
gh api -X PUT "repos/$REPO/environments/github-pages" --input - > /dev/null <<EOF
{"deployment_branch_policy":{"protected_branches":false,"custom_branch_policies":true}}
EOF
tag_only github-pages
echo "set GitHub Pages: published by the release run, from v* tags"
# main: PRs only, the CI checks passing, no force-push, no deletion.
id=$(gh api "repos/$REPO/rulesets" --jq '.[] | select(.target == "branch") | .id' | head -1)
checks='[{"context":"test"},{"context":"typecheck"},{"context":"compiled"},{"context":"app"}]'
rules=$(jq -n --argjson checks "$checks" '[{type:"deletion"},{type:"non_fast_forward"},{type:"pull_request",parameters:{allowed_merge_methods:["merge","squash","rebase"],dismiss_stale_reviews_on_push:false,require_code_owner_review:false,require_last_push_approval:false,required_approving_review_count:0,required_review_thread_resolution:false}},{type:"required_status_checks",parameters:{strict_required_status_checks_policy:false,required_status_checks:$checks}}]')
# The branch ruleset there is keeps its name and branches; with none, a new one covers main.
conds='{"ref_name":{"include":["~DEFAULT_BRANCH"],"exclude":[]}}' name=main
[ -z "$id" ] || { conds=$(gh api "repos/$REPO/rulesets/$id" --jq .conditions); name=$(gh api "repos/$REPO/rulesets/$id" --jq .name); }
body=$(jq -n --arg name "$name" --argjson conds "$conds" --argjson rules "$rules" '{name:$name,target:"branch",enforcement:"active",bypass_actors:[],conditions:$conds,rules:$rules}')
if [ -n "$id" ]; then gh api -X PUT "repos/$REPO/rulesets/$id" --input - <<< "$body" > /dev/null; else gh api -X POST "repos/$REPO/rulesets" --input - <<< "$body" > /dev/null; fi
echo "set main: PRs only, test, typecheck, compiled and app passing, no force-push or deletion"
echo "Done. Delete the .p12, the .p8 and Sparkle's key file, or keep them offline: GitHub holds what the release needs."
