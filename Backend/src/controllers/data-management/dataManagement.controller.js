const { v2: cloudinary } = require("cloudinary");
const { Readable } = require("stream");
const axios = require("axios");
const LogFile = require("../../models/log-file/Logfile.js");
const systemLogger = require("../../utils/systemLogger");

const PRIVATE_HEADERS = { "Cache-Control": "private, no-store, max-age=0", Pragma: "no-cache" };

// What the browser gets: no storage URL, so files are only reachable through
// the authorised download route.
const publicFields = (file) => ({
  _id: file._id, public_id: file.public_id, name: file.name, size: file.size,
  format: file.format, created_at: file.created_at,
});

function streamUpload(buffer, fileName) {
  return new Promise((resolve, reject) => {
    const uploadStream = cloudinary.uploader.upload_stream(
      {
        folder: "log-files",
        resource_type: "raw",
        // Not publicly reachable: downloads go through downloadLogFile below.
        type: "authenticated",
        public_id: fileName,
        use_filename: true,
        unique_filename: false,
        overwrite: true,
      },
      (error, result) => {
        if (error || !result) return reject(error || new Error("Upload failed"));
        resolve(result);
      }
    );
    Readable.from(buffer).pipe(uploadStream);
  });
}

const uploadLogFile = async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ success: false, message: "No file provided" });
    }
    const result = await streamUpload(req.file.buffer, req.file.originalname);
    const logFile = await LogFile.create({
      public_id: result.public_id,
      name: req.file.originalname,
      size: result.bytes,
      secure_url: result.secure_url,
      delivery_type: result.type || "authenticated",
      format: result.format || req.file.originalname.split(".").pop() || "raw",
      created_at: result.created_at,
    });

    await systemLogger({
      type: "success",
      action: "LOG_FILE_UPLOADED",
      user: req.user?._id,
      userEmail: req.user?.email,
      details: `Log file uploaded: ${req.file.originalname} (${result.bytes} bytes, record ${logFile._id})`,
      module: "log-files",
      ipAddress: req.ip,
    });

    return res.status(201).json({ success: true, data: publicFields(logFile) });
  } catch (error) {
    await systemLogger({
      type: "error",
      action: "LOG_FILE_UPLOAD_ERROR",
      user: req.user?._id,
      userEmail: req.user?.email,
      details: req.file?.originalname
        ? `Failed to upload ${req.file.originalname}: ${error.message}`
        : error.message,
      module: "log-files",
      ipAddress: req.ip,
    });

    return res.status(500).json({ success: false, message: error.message });
  }
};

const getLogFiles = async (req, res) => {
  try {
    const files = await LogFile.find().sort({ created_at: -1 });

    // Staff-only data: never stored by browsers, proxies or CDNs.
    res.set(PRIVATE_HEADERS);

    return res.status(200).json({ success: true, data: files.map(publicFields) });
  } catch (error) {
    await systemLogger({
      type: "error",
      action: "LOG_FILES_FETCH_ERROR",
      user: req.user?._id,
      userEmail: req.user?.email,
      details: error.message,
      module: "log-files",
      ipAddress: req.ip,
    });

    return res.status(500).json({ success: false, message: error.message });
  }
};

// Streams a log file to a signed-in staff member. The storage URL is signed
// here and never leaves the server.
const downloadLogFile = async (req, res) => {
  try {
    const file = await LogFile.findOne({ public_id: decodeURIComponent(req.params.publicId) }).lean();
    if (!file) return res.status(404).json({ success: false, message: "File not found" });

    const url = cloudinary.url(file.public_id, {
      resource_type: "raw", type: file.delivery_type || "upload", sign_url: true, secure: true,
    });
    const upstream = await axios.get(url, { responseType: "stream" });

    await systemLogger({
      type: "info",
      action: "LOG_FILE_DOWNLOADED",
      user: req.user?._id,
      userEmail: req.user?.email,
      details: `Log file downloaded: ${file.name}`,
      module: "log-files",
      ipAddress: req.ip,
    });

    res.set(PRIVATE_HEADERS);
    res.attachment(file.name);
    upstream.data.pipe(res);
  } catch (error) {
    await systemLogger({
      type: "error",
      action: "LOG_FILE_DOWNLOAD_ERROR",
      user: req.user?._id,
      userEmail: req.user?.email,
      details: error.message,
      module: "log-files",
      ipAddress: req.ip,
    });

    return res.status(502).json({ success: false, message: "Could not fetch the file from storage" });
  }
};

const deleteLogFile = async (req, res) => {
  try {
    const public_id = decodeURIComponent(req.params.publicId);
    const existing = await LogFile.findOne({ public_id }).select("delivery_type").lean();
    await cloudinary.uploader.destroy(public_id, { resource_type: "raw", type: existing?.delivery_type || "upload" });
    await LogFile.findOneAndDelete({ public_id });

    await systemLogger({
      type: "success",
      action: "LOG_FILE_DELETED",
      user: req.user?._id,
      userEmail: req.user?.email,
      details: `Log file deleted (public_id: ${public_id})`,
      module: "log-files",
      ipAddress: req.ip,
    });

    return res.status(200).json({ success: true, message: "File deleted successfully" });
  } catch (error) {
    await systemLogger({
      type: "error",
      action: "LOG_FILE_DELETE_ERROR",
      user: req.user?._id,
      userEmail: req.user?.email,
      details: req.params?.publicId
        ? `Failed to delete ${decodeURIComponent(req.params.publicId)}: ${error.message}`
        : error.message,
      module: "log-files",
      ipAddress: req.ip,
    });

    return res.status(500).json({ success: false, message: error.message });
  }
};

module.exports = { uploadLogFile, getLogFiles, downloadLogFile, deleteLogFile };