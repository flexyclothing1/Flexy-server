import z from "zod";

const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .optional()
    .nullable()
    .transform((v) => (v ? v : null));

// Money arrives as a number or numeric string; keep at most 2 decimals
const money = z.coerce
  .number({ message: "Must be a number" })
  .nonnegative("Cannot be negative")
  .max(999_999_999_999, "Amount is too large")
  .transform((v) => Math.round(v * 100) / 100);

const supplierFields = {
  name: z.string().trim().min(1, "Contact name is required").max(100),
  companyName: z.string().trim().min(1, "Company name is required").max(150),
  vatNumber: optionalText(50),
  email: z.string().trim().toLowerCase().email("Invalid email address").max(150),
  phone: z.string().trim().min(1, "Phone is required").max(30),
  address: z.string().trim().min(1, "Address is required").max(300),
  city: z.string().trim().min(1, "City is required").max(100),
  state: optionalText(100),
  postalCode: optionalText(20),
  country: optionalText(100),
  openingBalance: money.optional(),
  note: optionalText(1000),
};

export const createSupplierZodSchema = z.object({
  ...supplierFields,
  // Send a "welcome" email to the supplier after saving
  sendWelcomeEmail: z.boolean().optional(),
});

export const updateSupplierZodSchema = z
  .object(supplierFields)
  .partial()
  .extend({
    isActive: z.boolean().optional(),
    // true clears the current image (when no new file is uploaded)
    removeImage: z.boolean().optional(),
  });

export const bulkDeleteSupplierZodSchema = z.object({
  ids: z.array(z.string().uuid()).min(1, "Select at least one supplier").max(200),
});

// One CSV row. Header names are normalised to lowercase letters only, so
// "company_name" and "Company Name" both become "companyname".
export const importSupplierRowZodSchema = z.object({
  name: supplierFields.name,
  companyname: supplierFields.companyName,
  vatnumber: supplierFields.vatNumber,
  email: supplierFields.email,
  phonenumber: supplierFields.phone,
  address: supplierFields.address,
  city: supplierFields.city,
  state: supplierFields.state,
  postalcode: supplierFields.postalCode,
  country: supplierFields.country,
  image: optionalText(500),
});

export type TCreateSupplierPayload = z.infer<typeof createSupplierZodSchema>;
export type TUpdateSupplierPayload = z.infer<typeof updateSupplierZodSchema>;
