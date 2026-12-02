/* eslint-disable @typescript-eslint/no-explicit-any */
import status from "http-status";
import { Prisma } from "../../../generated/prisma/client";
import { RefundMode } from "../../../generated/prisma/enums";
import { prisma } from "../../lib/prisma";
import AppError from "../../errorHelpers/AppError";
import { IQueryParams } from "../../interfaces/query.interface";
import { QueryBuilder } from "../../utils/QueryBuilder";
import { deleteFileFromCloudinary } from "../../config/cloudinary.config";
import { normaliseCsvHeader, parseCsv } from "../../utils/csv";
import { sendEmail } from "../../utils/email";
import {
  importSupplierRowZodSchema,
  TCreateSupplierPayload,
  TUpdateSupplierPayload,
} from "./supplier.validation";

type Tx = Prisma.TransactionClient;

const SEARCHABLE_FIELDS = [
  "name",
  "companyName",
  "email",
  "phone",
  "vatNumber",
  "city",
];

const MAX_IMPORT_ROWS = 1000;
const MAX_EXPORT_ROWS = 5000;

// Serialises supplier writes so the "unique among active suppliers" check
// cannot race between two requests. Released when the transaction ends.
const lockSuppliers = (tx: Tx) =>
  tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('suppliers'))`;

// Company name and email must be unique among active suppliers
// (case-insensitive). Inactive suppliers may reuse them.
const assertUniqueAmongActive = async (
  tx: Tx,
  data: { companyName?: string; email?: string },
  excludeId?: string,
) => {
  const or: Prisma.SupplierWhereInput[] = [];
  if (data.companyName) {
    or.push({ companyName: { equals: data.companyName, mode: "insensitive" } });
  }
  if (data.email) {
    or.push({ email: { equals: data.email, mode: "insensitive" } });
  }
  if (or.length === 0) return;

  const clash = await tx.supplier.findFirst({
    where: { isActive: true, OR: or, ...(excludeId && { id: { not: excludeId } }) },
    select: { companyName: true, email: true },
  });
  if (!clash) return;

  if (data.companyName && clash.companyName.toLowerCase() === data.companyName.toLowerCase()) {
    throw new AppError(
      status.CONFLICT,
      `A supplier with company name "${data.companyName}" already exists`,
    );
  }
  throw new AppError(
    status.CONFLICT,
    `A supplier with email "${data.email}" already exists`,
  );
};

// Due = opening balance + purchases - payments - returns adjusted against due.
// Returns refunded in cash go to a money account and do NOT reduce the due.
const getSupplierTotals = async (supplier: { id: string; openingBalance: Prisma.Decimal }) => {
  const [purchases, returns] = await Promise.all([
    prisma.purchase.aggregate({
      where: { supplierId: supplier.id },
      _sum: { grandTotal: true, paidAmount: true },
      _count: true,
    }),
    prisma.purchaseReturn.groupBy({
      by: ["refundMode"],
      where: { supplierId: supplier.id },
      _sum: { grandTotal: true },
    }),
  ]);
  const zero = new Prisma.Decimal(0);
  const totalPurchased = purchases._sum.grandTotal ?? zero;
  const totalPaid = purchases._sum.paidAmount ?? zero;
  const returnedOf = (mode: RefundMode) => returns.find((r) => r.refundMode === mode)?._sum.grandTotal ?? zero;
  const totalReturned = returnedOf(RefundMode.CASH).plus(returnedOf(RefundMode.ADJUST_DUE));
  const returnedAgainstDue = returnedOf(RefundMode.ADJUST_DUE);

  return {
    openingBalance: supplier.openingBalance,
    purchaseCount: purchases._count,
    totalPurchased,
    totalPaid,
    totalReturned,
    returnedAgainstDue,
    due: supplier.openingBalance.plus(totalPurchased).minus(totalPaid).minus(returnedAgainstDue),
  };
};

const findSupplierOrThrow = async (id: string) => {
  const supplier = await prisma.supplier.findUnique({ where: { id } });
  if (!supplier) throw new AppError(status.NOT_FOUND, "Supplier not found");
  return supplier;
};

// ── Create ───────────────────────────────────────────────────────────

const createSupplier = async (
  payload: TCreateSupplierPayload,
  file: Express.Multer.File | undefined,
  userId: string,
) => {
  const { sendWelcomeEmail, ...data } = payload;

  const supplier = await prisma.$transaction(async (tx) => {
    await lockSuppliers(tx);
    await assertUniqueAmongActive(tx, data);

    return tx.supplier.create({
      data: {
        ...data,
        image: (file as any)?.path ?? null,
        createdById: userId,
      },
    });
  });

  // A failed email never undoes the save; the client shows a warning instead
  let warning: string | undefined;
  if (sendWelcomeEmail) {
    try {
      await sendEmail({
        to: supplier.email,
        subject: "Welcome as our supplier",
        templateName: "newSupplier",
        templateData: { name: supplier.name, companyName: supplier.companyName },
      });
    } catch {
      warning = "Supplier saved, but the welcome email could not be sent.";
    }
  }

  return { supplier, warning };
};

// ── Read ─────────────────────────────────────────────────────────────

// ?isActive=true (default) | false | all
const activeWhere = (isActive?: string): Prisma.SupplierWhereInput =>
  isActive === "all" ? {} : { isActive: isActive !== "false" };

const getSuppliers = async (queryParams: IQueryParams) => {
  const { isActive, ...params } = queryParams;

  return new QueryBuilder(prisma.supplier, params, {
    searchableFields: SEARCHABLE_FIELDS,
    filterableFields: ["city", "country"],
  })
    .search()
    .filter()
    .where(activeWhere(isActive))
    .sort()
    .paginate()
    .execute();
};

// Every matching supplier (no pagination) for CSV / PDF export
const exportSuppliers = async (queryParams: IQueryParams) => {
  const { isActive, searchTerm } = queryParams;

  return prisma.supplier.findMany({
    where: {
      ...activeWhere(isActive),
      ...(searchTerm && {
        OR: SEARCHABLE_FIELDS.map((field) => ({
          [field]: { contains: searchTerm, mode: "insensitive" },
        })),
      }),
    },
    orderBy: { companyName: "asc" },
    take: MAX_EXPORT_ROWS,
  });
};

// Async dropdowns (purchase / purchase return forms): active only, max 20
const searchSuppliers = async (q?: string) => {
  const term = q?.trim();

  return prisma.supplier.findMany({
    where: {
      isActive: true,
      ...(term && {
        OR: [
          { companyName: { contains: term, mode: "insensitive" } },
          { name: { contains: term, mode: "insensitive" } },
          { phone: { contains: term } },
        ],
      }),
    },
    select: { id: true, name: true, companyName: true, phone: true, email: true },
    orderBy: { companyName: "asc" },
    take: 20,
  });
};

const getSupplierById = async (id: string) => {
  const supplier = await prisma.supplier.findUnique({
    where: { id },
    include: { createdBy: { select: { id: true, name: true } } },
  });
  if (!supplier) throw new AppError(status.NOT_FOUND, "Supplier not found");

  return { ...supplier, summary: await getSupplierTotals(supplier) };
};

// One row per event with a running balance: opening balance (+), purchase
// (+ grand total), payment (- amount), return adjusted against due (- total).
const getSupplierLedger = async (id: string, from?: string, to?: string) => {
  const supplier = await findSupplierOrThrow(id);

  const fromDate = from ? new Date(from) : undefined;
  const toDate = to ? new Date(to) : undefined;
  if ((fromDate && isNaN(fromDate.getTime())) || (toDate && isNaN(toDate.getTime()))) {
    throw new AppError(status.BAD_REQUEST, "Invalid date range");
  }
  // Include the whole "to" day
  toDate?.setHours(23, 59, 59, 999);

  type Entry = {
    date: Date;
    type: "OPENING_BALANCE" | "PURCHASE" | "PAYMENT" | "RETURN";
    reference: string | null;
    description: string;
    debit: Prisma.Decimal; // increases what we owe
    credit: Prisma.Decimal; // decreases what we owe
  };

  const zero = new Prisma.Decimal(0);
  const events: Entry[] = [
    {
      date: supplier.createdAt,
      type: "OPENING_BALANCE",
      reference: null,
      description: "Opening balance",
      debit: supplier.openingBalance,
      credit: zero,
    },
  ];

  const [purchases, payments, returns] = await Promise.all([
    prisma.purchase.findMany({
      where: { supplierId: id },
      select: { id: true, date: true, referenceNo: true, grandTotal: true },
    }),
    prisma.payment.findMany({
      where: { purchase: { supplierId: id } },
      select: { date: true, reference: true, amount: true, method: true, purchase: { select: { referenceNo: true } } },
    }),
    prisma.purchaseReturn.findMany({
      where: { supplierId: id, refundMode: RefundMode.ADJUST_DUE },
      select: { date: true, referenceNo: true, grandTotal: true },
    }),
  ]);
  for (const p of purchases) {
    events.push({ date: p.date, type: "PURCHASE", reference: p.referenceNo, description: "Purchase", debit: p.grandTotal, credit: zero });
  }
  for (const p of payments) {
    events.push({
      date: p.date,
      type: "PAYMENT",
      reference: p.reference,
      description: `Payment for ${p.purchase?.referenceNo ?? "purchase"} (${p.method.toLowerCase().replace("_", " ")})`,
      debit: zero,
      credit: p.amount,
    });
  }
  for (const r of returns) {
    events.push({
      date: r.date,
      type: "RETURN",
      reference: r.referenceNo,
      description: "Purchase return adjusted against due",
      debit: zero,
      credit: r.grandTotal,
    });
  }
  events.sort((a, b) => a.date.getTime() - b.date.getTime());

  // Events before the range are carried in as the brought-forward balance
  let balance = zero;
  const entries: (Entry & { balance: Prisma.Decimal })[] = [];
  for (const event of events) {
    balance = balance.plus(event.debit).minus(event.credit);
    if (fromDate && event.date < fromDate) continue;
    if (toDate && event.date > toDate) continue;
    entries.push({ ...event, balance });
  }

  const broughtForward = entries.length
    ? entries[0].balance.minus(entries[0].debit).plus(entries[0].credit)
    : balance;

  return {
    supplier: { id: supplier.id, name: supplier.name, companyName: supplier.companyName },
    from: fromDate ?? null,
    to: toDate ?? null,
    broughtForward,
    entries,
    closingBalance: entries.length ? entries[entries.length - 1].balance : broughtForward,
  };
};

// Payments made to this supplier (profile tab)
const getSupplierPayments = async (id: string, queryParams: IQueryParams) => {
  await findSupplierOrThrow(id);
  return new QueryBuilder(prisma.payment, { sortBy: "date", ...queryParams }, { searchableFields: ["reference"] })
    .search()
    .where({ purchase: { supplierId: id } })
    .include({
      purchase: { select: { id: true, referenceNo: true } },
      account: { select: { id: true, name: true } },
    })
    .sort()
    .paginate()
    .execute();
};

// ── Update ───────────────────────────────────────────────────────────

const updateSupplier = async (
  id: string,
  payload: TUpdateSupplierPayload,
  file: Express.Multer.File | undefined,
) => {
  const existing = await findSupplierOrThrow(id);
  const { removeImage, ...data } = payload;

  const newImage: string | undefined = (file as any)?.path;
  const image = newImage ?? (removeImage ? null : undefined);

  const supplier = await prisma.$transaction(async (tx) => {
    const willBeActive = data.isActive ?? existing.isActive;
    // Re-check when the supplier is (or becomes) active
    if (willBeActive) {
      await lockSuppliers(tx);
      await assertUniqueAmongActive(
        tx,
        {
          companyName: data.companyName ?? existing.companyName,
          email: data.email ?? existing.email,
        },
        id,
      );
    }

    return tx.supplier.update({
      where: { id },
      data: { ...data, ...(image !== undefined && { image }) },
    });
  });

  if (image !== undefined && existing.image) {
    await deleteFileFromCloudinary(existing.image);
  }

  return supplier;
};

// ── Delete (soft) ────────────────────────────────────────────────────

// Suppliers are never hard-deleted: purchases keep their supplier link
const deleteSupplier = async (id: string) => {
  await findSupplierOrThrow(id);
  return prisma.supplier.update({ where: { id }, data: { isActive: false } });
};

const bulkDeleteSuppliers = async (ids: string[]) => {
  const result = await prisma.supplier.updateMany({
    where: { id: { in: ids }, isActive: true },
    data: { isActive: false },
  });
  return { deactivated: result.count };
};

// ── CSV import ───────────────────────────────────────────────────────

type ImportRowResult = {
  row: number; // line number in the file (header = 1)
  companyName?: string;
  status: "created" | "updated" | "error";
  message?: string;
};

// Header: name, image, company_name, vat_number, email, phone_number,
// address, city, state, postal_code, country. Upserts by company name and
// activates the supplier. Bad rows are reported, the rest are saved.
const importSuppliers = async (file: Express.Multer.File | undefined, userId: string) => {
  if (!file) throw new AppError(status.BAD_REQUEST, "CSV file is required");

  const [header, ...rows] = parseCsv(file.buffer.toString("utf8"));
  if (!header) throw new AppError(status.BAD_REQUEST, "The CSV file is empty");
  if (rows.length > MAX_IMPORT_ROWS) {
    throw new AppError(
      status.BAD_REQUEST,
      `Too many rows (${rows.length}). Import at most ${MAX_IMPORT_ROWS} at a time.`,
    );
  }

  const keys = header.map(normaliseCsvHeader);
  for (const required of ["name", "companyname", "email", "phonenumber", "address", "city"]) {
    if (!keys.includes(required)) {
      throw new AppError(status.BAD_REQUEST, `Missing column "${required}" in the CSV header`);
    }
  }

  const results: ImportRowResult[] = [];

  await prisma.$transaction(
    async (tx) => {
      await lockSuppliers(tx);

      for (const [index, cells] of rows.entries()) {
        const line = index + 2;
        const record = Object.fromEntries(keys.map((key, i) => [key, cells[i] ?? ""]));

        const parsed = importSupplierRowZodSchema.safeParse(record);
        if (!parsed.success) {
          const issue = parsed.error.issues[0];
          results.push({
            row: line,
            companyName: record.companyname || undefined,
            status: "error",
            message: `${issue.path.join(".")}: ${issue.message}`,
          });
          continue;
        }

        const r = parsed.data;
        const image = r.image && /^https?:\/\//i.test(r.image) ? r.image : undefined;
        const data = {
          name: r.name,
          companyName: r.companyname,
          vatNumber: r.vatnumber,
          email: r.email,
          phone: r.phonenumber,
          address: r.address,
          city: r.city,
          state: r.state,
          postalCode: r.postalcode,
          country: r.country,
          isActive: true,
          ...(image && { image }),
        };

        // Prefer the active supplier with this company name, else the newest inactive one
        const existing = await tx.supplier.findFirst({
          where: { companyName: { equals: data.companyName, mode: "insensitive" } },
          orderBy: [{ isActive: "desc" }, { updatedAt: "desc" }],
          select: { id: true },
        });

        try {
          await assertUniqueAmongActive(tx, { email: data.email }, existing?.id);

          if (existing) {
            await tx.supplier.update({ where: { id: existing.id }, data });
            results.push({ row: line, companyName: data.companyName, status: "updated" });
          } else {
            await tx.supplier.create({ data: { ...data, createdById: userId } });
            results.push({ row: line, companyName: data.companyName, status: "created" });
          }
        } catch (error: any) {
          if (!(error instanceof AppError)) throw error;
          results.push({
            row: line,
            companyName: data.companyName,
            status: "error",
            message: error.message,
          });
        }
      }
    },
    { timeout: 60_000, maxWait: 10_000 },
  );

  return {
    total: results.length,
    created: results.filter((r) => r.status === "created").length,
    updated: results.filter((r) => r.status === "updated").length,
    failed: results.filter((r) => r.status === "error").length,
    results,
  };
};

export const SupplierService = {
  createSupplier,
  getSuppliers,
  exportSuppliers,
  searchSuppliers,
  getSupplierById,
  getSupplierLedger,
  getSupplierPayments,
  updateSupplier,
  deleteSupplier,
  bulkDeleteSuppliers,
  importSuppliers,
};
