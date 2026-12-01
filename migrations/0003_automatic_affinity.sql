UPDATE relay_config
SET settings = settings || '{"session_ttl_secs":0,"prefix_ttl_secs":0}'::jsonb,
    revision = revision + 1
WHERE singleton
  AND settings->'session_ttl_secs' = '1800'::jsonb
  AND settings->'prefix_ttl_secs' = '1800'::jsonb;
