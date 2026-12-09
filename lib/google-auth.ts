import { google } from "googleapis";
import type { MailAccount } from "./mail/accounts.js";

export interface GoogleSecrets {
  saKey: string;
  oauthClientId: string;
  oauthClientSecret: string;
  oauthRefreshToken: string;
}

export function buildGoogleAuth(account: MailAccount, s: GoogleSecrets, scopes: string[]) {
  if (account.auth === "dwd") {
    const sa = JSON.parse(s.saKey);
    return new google.auth.JWT({
      email: sa.client_email,
      key: sa.private_key,
      scopes,
      subject: account.email, // impersonácia Workspace používateľa
    });
  }
  const o = new google.auth.OAuth2(s.oauthClientId, s.oauthClientSecret);
  o.setCredentials({ refresh_token: s.oauthRefreshToken });
  return o;
}
