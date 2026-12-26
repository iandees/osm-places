#!/usr/bin/env bash
# Manage the update stack (weekly full build, daily diff update).
#   infra/aws/deploy.sh deploy [--set-r2-credentials]   create/update the stack and publish the builder code (git HEAD)
#   infra/aws/deploy.sh set-node-token <file>           store the node-location-resolver token for the builder
#   infra/aws/deploy.sh run-now [full|update]           start a run now (default: update)
#   infra/aws/deploy.sh status                          schedule, running builders, recent logs
#   infra/aws/deploy.sh logs [run-id]                   print a log (default: latest)
# Uses AWS_PROFILE (default openaddresses) in us-east-1. --set-r2-credentials reads access_key_id, secret_access_key
# and endpoint from ./.env and stores them as the SecureString parameter /osm-places/r2.
set -euo pipefail
cd "$(dirname "$0")/../.."
export AWS_PROFILE="${AWS_PROFILE:-openaddresses}" AWS_DEFAULT_REGION=us-east-1
if command -v aws >/dev/null; then AWS=(aws); else AWS=(uv run --quiet --with=awscli aws); fi
STACK=osm-places-update
VPC="${VPC_ID:-vpc-3f2aa15a}"
out() { "${AWS[@]}" cloudformation describe-stacks --stack-name $STACK --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" --output text; }

case "${1:-}" in
deploy)
  "${AWS[@]}" cloudformation deploy --stack-name $STACK --template-file infra/aws/update-stack.yml \
    --capabilities CAPABILITY_IAM --tags Project=osm-places --parameter-overrides "VpcId=$VPC" --no-fail-on-empty-changeset
  BUCKET=$(out Bucket)
  # CloudFormation doesn't propagate the stack tag to the launch template, so tag it directly.
  "${AWS[@]}" ec2 create-tags --resources "$(out LaunchTemplateId)" --tags Key=Project,Value=osm-places
  git archive --format=tar.gz HEAD | "${AWS[@]}" s3 cp - "s3://$BUCKET/builder/repo.tgz" --quiet
  "${AWS[@]}" s3 cp infra/aws/run-build.sh "s3://$BUCKET/builder/run-build.sh" --quiet
  echo "published builder code from $(git rev-parse --short HEAD) to s3://$BUCKET/builder/"
  if [ "${2:-}" = "--set-r2-credentials" ]; then
    TMP=$(mktemp); chmod 600 "$TMP"; trap 'rm -f "$TMP"' EXIT
    python3 - > "$TMP" <<'PY'
import json, re
env = dict(l.rstrip("\n").split("=", 1) for l in open(".env") if "=" in l and not l.startswith("#"))
print(json.dumps({"account_id": re.search(r"[0-9a-f]{32}", env["endpoint"]).group(0),
                  "access_key_id": env["access_key_id"], "secret_access_key": env["secret_access_key"]}))
PY
    # --tags can't be combined with --overwrite, so tag on first create and just overwrite afterwards.
    "${AWS[@]}" ssm put-parameter --name /osm-places/r2 --type SecureString --tags Key=Project,Value=osm-places --value "file://$TMP" >/dev/null 2>&1 \
      || "${AWS[@]}" ssm put-parameter --name /osm-places/r2 --type SecureString --overwrite --value "file://$TMP" >/dev/null
    echo "stored /osm-places/r2"
  fi
  echo "alerts: subscribe to $(out TopicArn), e.g. aws sns subscribe --topic-arn $(out TopicArn) --protocol email --notification-endpoint <address>"
  ;;
set-node-token)
  [ -s "${2:-}" ] || { echo "usage: deploy.sh set-node-token <file>"; exit 2; }
  "${AWS[@]}" ssm put-parameter --name /osm-places/node-locations-token --type SecureString --overwrite --value "file://$2" >/dev/null
  echo "stored /osm-places/node-locations-token"
  ;;
run-now)
  MODE="${2:-update}"
  case "$MODE" in full) TYPE=() ;; update) TYPE=(--instance-type m6id.xlarge) ;; *) echo "mode is full or update"; exit 2 ;; esac
  "${AWS[@]}" ec2 run-instances --launch-template "LaunchTemplateId=$(out LaunchTemplateId),Version=\$Latest" \
    --count 1 ${TYPE[@]+"${TYPE[@]}"} --tag-specifications "ResourceType=instance,Tags=[{Key=Project,Value=osm-places},{Key=Name,Value=osm-places-update},{Key=Mode,Value=$MODE}]" \
    --query 'Instances[0].InstanceId' --output text
  ;;
status)
  for S in weekly daily; do
    "${AWS[@]}" scheduler get-schedule --name "osm-places-$S-update" --query '[Name,State,ScheduleExpression]' --output text
  done
  "${AWS[@]}" ec2 describe-instances --filters Name=tag:Project,Values=osm-places Name=tag:Name,Values=osm-places-update \
    Name=instance-state-name,Values=pending,running,stopping,stopped --query 'Reservations[].Instances[].[InstanceId,InstanceType,State.Name,LaunchTime]' --output text
  "${AWS[@]}" s3 ls "s3://$(out Bucket)/logs/" | tail -5
  ;;
logs)
  BUCKET=$(out Bucket)
  RUN="${2:-$("${AWS[@]}" s3 ls "s3://$BUCKET/logs/" | awk '{print $4}' | sort | tail -1)}"
  "${AWS[@]}" s3 cp "s3://$BUCKET/logs/${RUN%.log}.log" -
  ;;
*) sed -n 2,10p "$0"; exit 2 ;;
esac
