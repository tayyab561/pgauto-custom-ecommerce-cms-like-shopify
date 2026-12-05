-- Hardening pass 1: audit_logs is append-only in the database, not just by
-- convention. The API only ever INSERTs; these triggers make UPDATE, DELETE
-- and TRUNCATE fail on every connection, the application's included, so a bug
-- or an injected query cannot rewrite history. Getting round them takes an
-- explicit ALTER TABLE ... DISABLE TRIGGER by the table owner. `prisma migrate
-- reset` still works: it drops the schema rather than deleting rows.

CREATE OR REPLACE FUNCTION audit_logs_reject_change() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'audit_logs is append-only: % is not allowed', TG_OP
        USING ERRCODE = 'insufficient_privilege';
END;
$$;

CREATE TRIGGER audit_logs_no_update_or_delete
    BEFORE UPDATE OR DELETE ON "audit_logs"
    FOR EACH ROW EXECUTE FUNCTION audit_logs_reject_change();

CREATE TRIGGER audit_logs_no_truncate
    BEFORE TRUNCATE ON "audit_logs"
    FOR EACH STATEMENT EXECUTE FUNCTION audit_logs_reject_change();
