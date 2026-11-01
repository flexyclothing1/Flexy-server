import z from "zod";

const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .optional()
    .nullable()
    .transform((v) => (v ? v : null));

const warehouseFields = {
  name: z.string().trim().min(1, "Name is required").max(100),
  phone: optionalText(30),
  email: z
    .union([z.literal(""), z.string().trim().toLowerCase().email("Invalid email address").max(150)])
    .optional()
    .nullable()
    .transform((v) => (v ? v : null)),
  address: z.string().trim().min(1, "Address is required").max(300),
};

export const createWarehouseZodSchema = z.object({
  ...warehouseFields,
  isDefault: z.boolean().optional(),
});

export const updateWarehouseZodSchema = z
  .object(warehouseFields)
  .partial()
  .extend({
    isDefault: z.boolean().optional(),
    isActive: z.boolean().optional(),
  });

export const bulkDeleteWarehouseZodSchema = z.object({
  ids: z.array(z.string().uuid()).min(1, "Select at least one warehouse").max(100),
});

// CSV row; headers normalised to lowercase letters only
export const importWarehouseRowZodSchema = z.object({
  name: warehouseFields.name,
  phone: warehouseFields.phone,
  email: warehouseFields.email,
  address: warehouseFields.address,
});

export type TCreateWarehousePayload = z.infer<typeof createWarehouseZodSchema>;
export type TUpdateWarehousePayload = z.infer<typeof updateWarehouseZodSchema>;
