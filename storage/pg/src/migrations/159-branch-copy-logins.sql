-- A copy is opened with a login of its own, made with it. One made before has none and cannot be
-- opened: it reads as failed, so whoever asks for it next gets a new one. One on its way out goes on.
UPDATE hosted_branch_copies
SET revision = revision + 1,
  record = record || jsonb_build_object(
    'login', NULL,
    'takenAt', NULL,
    'attempt', NULL,
    'error', COALESCE(
      record->>'error',
      '[Sixb] This copy was made before copies had a database login of their own: ask for it again.'
    )
  )
WHERE record->>'wanted' <> 'deleted';
