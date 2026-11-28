-- CreateTable
CREATE TABLE "email_contacts" (
    "id" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL,
    "botId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "address" TEXT NOT NULL,
    "subject" TEXT,
    "lastMessageId" TEXT,
    "lastReplyAt" TIMESTAMP(3),
    "optedOutAt" TIMESTAMP(3),
    "sentCount" INTEGER NOT NULL DEFAULT 0,
    "windowStartedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSentAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "email_contacts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "email_outbound" (
    "id" TEXT NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "contactId" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "inReplyTo" TEXT,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3),
    "messageId" TEXT,
    "sourceMessageId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "email_outbound_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "email_contacts_spaceId_botId_idx" ON "email_contacts"("spaceId", "botId");

-- CreateIndex
CREATE UNIQUE INDEX "email_contacts_spaceId_address_key" ON "email_contacts"("spaceId", "address");

-- CreateIndex
CREATE UNIQUE INDEX "email_outbound_idempotencyKey_key" ON "email_outbound"("idempotencyKey");

-- CreateIndex
CREATE INDEX "email_outbound_status_nextAttemptAt_idx" ON "email_outbound"("status", "nextAttemptAt");

-- AddForeignKey
ALTER TABLE "email_contacts" ADD CONSTRAINT "email_contacts_spaceId_fkey" FOREIGN KEY ("spaceId") REFERENCES "spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "email_contacts" ADD CONSTRAINT "email_contacts_botId_fkey" FOREIGN KEY ("botId") REFERENCES "bots"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "email_outbound" ADD CONSTRAINT "email_outbound_contactId_fkey" FOREIGN KEY ("contactId") REFERENCES "email_contacts"("id") ON DELETE CASCADE ON UPDATE CASCADE;
