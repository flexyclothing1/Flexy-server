import multer from "multer";
import status from "http-status";
import AppError from "../errorHelpers/AppError";

// CSV files are parsed in memory (req.file.buffer), not uploaded to Cloudinary
export const csvUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 2 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const isCsv =
      file.originalname.toLowerCase().endsWith(".csv") ||
      ["text/csv", "application/vnd.ms-excel"].includes(file.mimetype);
    if (isCsv) cb(null, true);
    else cb(new AppError(status.BAD_REQUEST, "Only .csv files are allowed"));
  },
});
