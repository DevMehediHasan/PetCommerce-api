-- CreateIndex
CREATE INDEX "payments_open_review_idx" ON "payments"("created_at") WHERE ((review_reason IS NOT NULL) AND (review_resolved_at IS NULL));

