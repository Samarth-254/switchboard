# Private Notes Encryption Protocol

## Key Ownership
- **Workspace agents** share an out-of-band workspace passphrase entered in the browser (`scaffold/web/src/crypto.ts`).
- The browser derives a 256-bit `AES-GCM` `CryptoKey` using `PBKDF2` (`SHA-256`, 100,000 iterations, salt `switchboard:<workspace>`).
- The passphrase is cached only in the browser's `localStorage` (`sb_note_key:<workspace>`). **The server never receives the passphrase or the derived key.**

## What the Server Stores
- `POST /api/conversations/:contact/notes?workspace=` stores documents in MongoDB (`notes` collection) containing only:
  - `workspace`, `contact`, `author`, `createdAt`
  - `iv`: random 12-byte initialization vector (base64)
  - `ciphertext`: `AES-GCM` encrypted payload + authentication tag (base64)
- The server never sees or stores plaintext notes.

## Three Attacks This Scheme Does Not Stop
1. **Compromised client / XSS:** An attacker who runs JavaScript in the agent's browser can read `localStorage`, the derived `CryptoKey`, or plaintext notes before encryption.
2. **Offline brute-force of a weak passphrase:** If an attacker obtains MongoDB `notes` documents, they can brute-force a low-entropy workspace passphrase offline against the deterministic salt `switchboard:<workspace>`.
3. **Metadata & traffic analysis:** The server and database still see who wrote a note (`author`), which `workspace` and `contact` it belongs to, when it was created (`createdAt`), and the approximate length of the note.
