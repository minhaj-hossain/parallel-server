import dotenv from "dotenv";
import { FilterAction, FilterType, PrismaClient, StaffRole } from "@prisma/client";
import { hashPassword } from "better-auth/crypto";

dotenv.config({ path: ".env.local" });
dotenv.config();

const prisma = new PrismaClient();

const DEFAULT_FILTER_RULES: Array<{
  type: FilterType;
  pattern: string;
  action: FilterAction;
}> = [
  // Catch common URLs, invite links, shorteners, and phishing links
  {
    type: FilterType.LINK,
    pattern: "https?://|www\\.|\\b(?:t\\.me|wa\\.me|bit\\.ly|tinyurl\\.com|discord\\.gg)/\\S+",
    action: FilterAction.MASK,
  },
  // Catch Bangladesh mobile numbers (013-019XXXXXXXX, with optional +88 / spaces / dashes)
  {
    type: FilterType.REGEX,
    pattern: "(?:\\+?88[\\s-]?)?01[3-9][\\s-]?\\d{2}[\\s-]?\\d{6}",
    action: FilterAction.MASK,
  },
];

async function seedAdmin() {
  const email = process.env.SEED_ADMIN_EMAIL?.trim().toLowerCase();
  const password = process.env.SEED_ADMIN_PASSWORD;
  const name = process.env.SEED_ADMIN_NAME?.trim() || "Whispr Admin";

  if (!email || !password) {
    console.log("Skipping ADMIN seed: SEED_ADMIN_EMAIL or SEED_ADMIN_PASSWORD not set.");
    return;
  }

  if (password.length < 10) {
    throw new Error("SEED_ADMIN_PASSWORD must be at least 10 characters long.");
  }

  const existing = await prisma.user.findUnique({ where: { email } });
  if (existing) {
    console.log("ADMIN account already exists for configured email — skipping creation.");
    return;
  }

  const passwordHash = await hashPassword(password);

  await prisma.$transaction(async (tx) => {
    const user = await tx.user.create({
      data: {
        name,
        email,
        emailVerified: true,
        role: StaffRole.ADMIN,
        isActive: true,
      },
    });

    await tx.account.create({
      data: {
        accountId: user.id,
        providerId: "credential",
        userId: user.id,
        password: passwordHash,
      },
    });
  });

  console.log("Seeded initial ADMIN account.");
}

async function seedFilterRules() {
  for (const rule of DEFAULT_FILTER_RULES) {
    const exists = await prisma.filterRule.findFirst({
      where: { type: rule.type, pattern: rule.pattern },
    });

    if (!exists) {
      await prisma.filterRule.create({ data: rule });
    }
  }

  console.log("Default filter rules ensured.");
}

async function main() {
  await seedAdmin();
  await seedFilterRules();
}

main()
  .catch((err) => {
    console.error("Seed failed:", err instanceof Error ? err.message : err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
