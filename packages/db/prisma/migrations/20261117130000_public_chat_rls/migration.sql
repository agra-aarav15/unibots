-- Row-level security for the tables the public customer page and email outreach added. Each is
-- space-scoped: a tenant sees only its own Space, and a named system context bypasses the policy.
-- `packages/db/src/row-security.ts` lists these models; a test asserts the two sets match exactly.

ALTER TABLE "customer_chat_links" ENABLE ROW LEVEL SECURITY;
CREATE POLICY customer_chat_links_tenant ON "customer_chat_links"
  USING ("spaceId" = NULLIF(current_setting('app.space_id', true), ''));
CREATE POLICY customer_chat_links_system ON "customer_chat_links"
  USING (current_setting('app.rls_bypass', true) = 'on');

ALTER TABLE "customer_chats" ENABLE ROW LEVEL SECURITY;
CREATE POLICY customer_chats_tenant ON "customer_chats"
  USING (EXISTS (
    SELECT 1 FROM "customer_chat_links" l
    WHERE l."id" = "customer_chats"."linkId"
      AND l."spaceId" = NULLIF(current_setting('app.space_id', true), '')
  ));
CREATE POLICY customer_chats_system ON "customer_chats"
  USING (current_setting('app.rls_bypass', true) = 'on');

ALTER TABLE "email_contacts" ENABLE ROW LEVEL SECURITY;
CREATE POLICY email_contacts_tenant ON "email_contacts"
  USING ("spaceId" = NULLIF(current_setting('app.space_id', true), ''));
CREATE POLICY email_contacts_system ON "email_contacts"
  USING (current_setting('app.rls_bypass', true) = 'on');

ALTER TABLE "email_outbound" ENABLE ROW LEVEL SECURITY;
CREATE POLICY email_outbound_tenant ON "email_outbound"
  USING (EXISTS (
    SELECT 1 FROM "email_contacts" c
    WHERE c."id" = "email_outbound"."contactId"
      AND c."spaceId" = NULLIF(current_setting('app.space_id', true), '')
  ));
CREATE POLICY email_outbound_system ON "email_outbound"
  USING (current_setting('app.rls_bypass', true) = 'on');