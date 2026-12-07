import { hashPassword } from "better-auth/crypto";

const password = process.env.SHORTLINE_ADMIN_PASSWORD ?? "";
if (password.length < 12) {
  console.error(
    "Set SHORTLINE_ADMIN_PASSWORD to at least 12 characters in the environment. Do not pass the password as an argument. The hash is printed once.",
  );
  process.exit(1);
}

process.stdout.write(`${await hashPassword(password)}\n`);
