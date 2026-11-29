import prisma from '../config/prisma.js';
import { NotFound } from './http-error.js';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Resolve a target class by numeric ID, UUID public_id, or fallback to the first active class.
 * @param {string|number|bigint|null|undefined} classId
 */
export async function resolveClass(classId) {
  if (classId) {
    const str = String(classId).trim();
    const isClassUuid = UUID_REGEX.test(str);
    const isNum = /^\d+$/.test(str);
    if (!isClassUuid && !isNum) {
      throw new NotFound('Lớp học không tồn tại hoặc mã định danh không hợp lệ');
    }
    const targetClass = await prisma.class.findFirst({
      where: {
        OR: [
          ...(isClassUuid ? [{ public_id: str }] : []),
          ...(isNum ? [{ class_id: BigInt(str) }] : []),
        ],
        deleted_at: null,
      },
      include: { school_year: true },
    });
    if (!targetClass) {
      throw new NotFound('Lớp học không tồn tại');
    }
    return targetClass;
  }

  const defaultClass = await prisma.class.findFirst({
    where: { deleted_at: null },
    include: { school_year: true },
    orderBy: { class_id: 'asc' },
  });
  if (!defaultClass) {
    throw new NotFound('Không tìm thấy lớp học nào');
  }
  return defaultClass;
}
