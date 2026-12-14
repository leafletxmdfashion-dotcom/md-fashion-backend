-- Record history (GET /history/:kind/:id) looks events up by the record they name: metadata @> {"inwardId": "…"}
-- and, for Undo everything, metadata @> {"items": [{"kind": "…", "id": "…"}]}.
CREATE INDEX audit_events_metadata_idx ON audit_events USING gin (metadata jsonb_path_ops);
