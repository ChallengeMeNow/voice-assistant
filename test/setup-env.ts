// Testy nesmú závisieť od prostredia vývojára: s exportovaným KB_SUBJECT by sa (nezmenené) testy
// behu `claude` pokúsili o skutočné čítanie Drive.
for (const k of ["KB_SUBJECT", "KB_MAIL_ACCOUNT", "KB_TRANSCRIPTS_DIR", "KB_LOCAL_DIR"]) delete process.env[k];
