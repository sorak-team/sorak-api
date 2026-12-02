import { v4 as uuidv4 } from 'uuid';
import { storageService } from '../services/storage.service.js';
import { BadRequest } from '../utils/http-error.js';

class UploadController {
  /**
   * POST /api/upload/avatar
   * Upload and optimize profile avatar for teachers or students
   */
  async uploadAvatar(req, res, next) {
    try {
      if (!req.file) {
        throw new BadRequest('Vui lòng chọn tệp ảnh để tải lên');
      }

      // Process and optimize image with Sharp (256x256 WebP, 85% quality)
      const optimizedBuffer = await storageService.processAvatar(req.file.buffer);

      // Persist via StorageService adapter
      const filename = `avatar_${uuidv4()}.webp`;
      const result = await storageService.upload(filename, optimizedBuffer, 'image/webp');

      res.success(
        {
          url: result.url,
          relativeUrl: result.relativeUrl,
          size: result.size,
        },
        'Tải ảnh lên thành công',
        201,
      );
    } catch (err) {
      next(err);
    }
  }

  /**
   * POST /api/upload/pickup
   * Upload pickup authorization photo or parent verification image to MinIO S3
   */
  async uploadPickup(req, res, next) {
    try {
      if (!req.file) {
        throw new BadRequest('Vui lòng chọn tệp ảnh để tải lên');
      }

      const ext = req.file.mimetype.split('/')[1] || 'webp';
      const filename = `pickup_${uuidv4()}.${ext}`;
      const result = await storageService.upload(filename, req.file.buffer, req.file.mimetype);

      res.success(
        {
          url: result.url,
          relativeUrl: result.relativeUrl,
          size: result.size,
        },
        'Tải ảnh đón trẻ lên thành công',
        201,
      );
    } catch (err) {
      next(err);
    }
  }

  /**
   * POST /api/upload/bulletin & POST /api/upload/notification
   * Upload bulletin image directly to MinIO S3
   */
  async uploadBulletin(req, res, next) {
    try {
      if (!req.file) {
        throw new BadRequest('Vui lòng chọn tệp ảnh để tải lên');
      }

      const mime = req.file.mimetype || 'image/jpeg';
      let ext = mime.split('/')[1] || 'jpg';
      if (ext === 'jpeg') ext = 'jpg';

      const filename = `bulletin_${uuidv4()}.${ext}`;
      const result = await storageService.upload(filename, req.file.buffer, mime);

      res.success(
        {
          url: result.url,
          relativeUrl: result.relativeUrl,
          size: result.size,
          filename: req.file.originalname || filename,
        },
        'Tải ảnh bản tin lên MinIO S3 thành công',
        201,
      );
    } catch (err) {
      next(err);
    }
  }
}

export default new UploadController();
