import multer from "multer";
import { CloudinaryStorage } from "multer-storage-cloudinary";
import { cloudinaryUpload } from "./cloudinary.config";

const storage = new CloudinaryStorage({
  cloudinary: cloudinaryUpload,
  params: async (req, file) => {
    const originalName = file.originalname;
    const extension = originalName.split(".").pop()?.toLocaleLowerCase();

    const fileNameWithoutExtension = originalName
      .split(".")
      .slice(0, -1)
      .join(".")
      .toLowerCase()
      .replace(/\s+/g, "-")
      // eslint-disable-next-line no-useless-escape
      .replace(/[^a-z0-9\-]/g, "");

    const uniqueName =
      Math.random().toString(36).substring(2) +
      "-" +
      Date.now() +
      "-" +
      fileNameWithoutExtension;

    const folder =
      extension === "pdf"
        ? "pdfs"
        : file.mimetype.startsWith("video/")
          ? "videos"
          : "images";

    // Photos (JPG, PNG, ...) are stored as WebP: Cloudinary converts them on
    // upload, caps the long side at 2000px and picks the quality, so a 3-4 MB
    // camera JPG ends up a few hundred KB. GIF (animation), SVG and ICO
    // keep their own format.
    const keepFormat = ["image/gif", "image/svg+xml", "image/x-icon", "image/vnd.microsoft.icon"];
    const toWebp = file.mimetype.startsWith("image/") && !keepFormat.includes(file.mimetype);

    return {
      folder: `shoemart/${folder}`,
      public_id: uniqueName,
      resource_type: "auto",
      ...(toWebp && {
        format: "webp",
        transformation: [{ width: 2000, height: 2000, crop: "limit", quality: "auto:good" }],
      }),
    };
  },
});

export const multerUpload = multer({ storage });
