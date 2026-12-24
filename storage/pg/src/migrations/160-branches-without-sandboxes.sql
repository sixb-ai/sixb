-- A branch is its copies of production, and what a deploy and the remote say of it: nothing runs it
-- in a sandbox any more. One being deleted hands that to its copies, whose last takes the row along.
UPDATE hosted_branch_copies AS copy
SET revision = copy.revision + 1,
  record = copy.record || '{"wanted": "deleted", "attempt": null, "error": null}'::jsonb
FROM hosted_branches AS branch
WHERE branch.project_id = copy.project_id
  AND branch.name = copy.branch
  AND branch.record->>'wanted' = 'deleted'
  AND copy.record->>'wanted' <> 'deleted';

UPDATE hosted_branches
SET revision = revision + 1,
  record = record - ARRAY[
    'wanted', 'state', 'port', 'sandbox', 'url', 'generation', 'commit', 'error', 'remoteError',
    'notices', 'owner', 'leaseExpiresAt', 'openedAt', 'lastSeenAt'
  ];
