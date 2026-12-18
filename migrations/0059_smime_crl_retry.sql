-- Until the fix that added this migration, a CRL of more than about 1,000 entries did not
-- parse (asn1js stops at 10,000 nodes unless told otherwise), so the signers of the two
-- S/MIME CAs with long lists were recorded with revocation `unchecked` and no retry.
-- Check those once more; a certificate expired by now comes back `unchecked` again.
UPDATE mail_smime SET revocation_retry = 1
WHERE revocation = 'unchecked' AND revocation_retry = 0 AND attempts < 5;
