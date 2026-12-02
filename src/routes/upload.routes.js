import { Router } from 'express';
import multer from 'multer';
import uploadController from '../controllers/upload.controller.js';
import { authMiddleware } from '../middlewares/auth.js';
import { BadRequest } from '../utils/http-error.js';

const router = Router();
router.use(authMiddleware);

// Configure Multer with MemoryStorage (max 2MB per upload specs)
const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 2 * 1024 * 1024, // 2MB
  },
  fileFilter: (req, file, cb) => {
    const allowedMimes = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
    if (allowedMimes.includes(file.mimetype)) {
      cb(null, true);
    } else {
      cb(
        new BadRequest('Định dạng tệp không được hỗ trợ. Vui lòng tải lên ảnh JPG, PNG hoặc WebP.'),
      );
    }
  },
});

// Configure Multer for Bulletin attachments (max 10MB per file)
const bulletinUpload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 10 * 1024 * 1024, // 10MB
  },
  fileFilter: (req, file, cb) => {
    const allowedMimes = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
    if (allowedMimes.includes(file.mimetype)) {
      cb(null, true);
    } else {
      cb(
        new BadRequest(
          'Định dạng tệp không được hỗ trợ. Vui lòng tải lên ảnh JPG, PNG, GIF hoặc WebP.',
        ),
      );
    }
  },
});

router.post('/avatar', upload.single('file'), uploadController.uploadAvatar);
router.post('/pickup', upload.single('file'), uploadController.uploadPickup);
router.post('/bulletin', bulletinUpload.single('file'), uploadController.uploadBulletin);
router.post('/notification', bulletinUpload.single('file'), uploadController.uploadBulletin);

export default router;
