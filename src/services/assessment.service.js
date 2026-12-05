import prisma from '../config/prisma.js';
import { NotFound, BadRequest } from '../utils/http-error.js';
import logger from '../utils/logger.js';
import { resolveClass as resolveClassHelper } from '../utils/class-resolver.helper.js';
import { notificationService } from './notification.service.js';
import { TIMETABLE_DAYS } from './mock-data.js';
import { getClassificationFromZScores } from '../utils/who-calculator.js';

/**
 * Safely parse date from various formats (YYYY-MM-DD, DD/MM, DD/MM/YYYY, or Date object)
 */
function parseAssessmentDate(dateInput) {
  if (!dateInput) return new Date('2026-10-14T00:00:00.000Z');
  if (dateInput instanceof Date && !isNaN(dateInput.getTime())) {
    return dateInput;
  }
  if (typeof dateInput === 'string') {
    const trimmed = dateInput.trim();
    // Format: DD/MM/YYYY
    if (/^\d{1,2}\/\d{1,2}\/\d{4}$/.test(trimmed)) {
      const [d, m, y] = trimmed.split('/');
      return new Date(`${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')}T00:00:00.000Z`);
    }
    // Format: DD/MM (assume 2026 academic year)
    if (/^\d{1,2}\/\d{1,2}$/.test(trimmed)) {
      const [d, m] = trimmed.split('/');
      return new Date(`2026-${m.padStart(2, '0')}-${d.padStart(2, '0')}T00:00:00.000Z`);
    }
    // Format: YYYY-MM-DD
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
      return new Date(`${trimmed}T00:00:00.000Z`);
    }
    const parsed = new Date(trimmed);
    if (!isNaN(parsed.getTime())) {
      return parsed;
    }
  }
  return new Date('2026-10-14T00:00:00.000Z');
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (val) => typeof val === 'string' && UUID_REGEX.test(val.trim());

const DOMAIN_LABELS = {
  PHYSICAL: 'Phát triển thể chất',
  COGNITIVE: 'Phát triển nhận thức',
  LANGUAGE: 'Phát triển ngôn ngữ',
  SOCIO_EMOTIONAL: 'Phát triển tình cảm - kỹ năng xã hội',
  AESTHETIC: 'Phát triển thẩm mỹ',
};

class AssessmentService {
  /**
   * Helper to resolve target class
   */
  async resolveClass(classId) {
    return resolveClassHelper(classId);
  }

  /**
   * Helper to resolve evaluator account_id (BigInt)
   * Handles numeric string/number, UUID public_id, or fallback to class teacher / default (40n)
   */
  async resolveEvaluatorAccountId(evaluatedBy, classId = null) {
    let evalAccountId = null;
    if (evaluatedBy) {
      const strEval = String(evaluatedBy).trim();
      if (/^\d+$/.test(strEval)) {
        const acc = await prisma.account.findUnique({
          where: { account_id: BigInt(strEval) },
          select: { account_id: true },
        });
        if (acc) evalAccountId = acc.account_id;
      } else if (isUuid(strEval)) {
        const acc = await prisma.account.findUnique({
          where: { public_id: strEval },
          select: { account_id: true },
        });
        if (acc) {
          evalAccountId = acc.account_id;
        }
      }
    }
    if (!evalAccountId && classId) {
      try {
        const parsedClass = /^\d+$/.test(String(classId))
          ? { class_id: BigInt(classId) }
          : isUuid(String(classId))
            ? { public_id: String(classId) }
            : null;
        if (parsedClass) {
          const teacherAlloc = await prisma.teacherClass.findFirst({
            where: {
              class: parsedClass,
              left_at: null,
            },
            include: {
              teacher: { select: { account_id: true } },
            },
          });
          if (teacherAlloc?.teacher?.account_id) {
            evalAccountId = teacherAlloc.teacher.account_id;
          }
        }
      } catch (err) {
        // ignore fallback errors
      }
    }
    if (!evalAccountId) {
      const firstAcc = await prisma.account.findFirst({
        where: { is_active: true },
        orderBy: { account_id: 'asc' },
        select: { account_id: true },
      });
      evalAccountId = firstAcc ? firstAcc.account_id : 1n;
    }
    return evalAccountId;
  }

  /**
   * Helper to resolve enrolled students
   */
  async getEnrolledStudents(classId, targetDate = null) {
    const targetClass = await prisma.class.findUnique({
      where: { class_id: classId },
      include: { school_year: true },
    });
    const isClassYearEnded =
      targetClass?.school_year?.status === 'COMPLETED' ||
      targetClass?.school_year?.status === 'ENDED';

    const enrollments = await prisma.studentEnrollment.findMany({
      where: {
        class_id: classId,
        student: { deleted_at: null },
        status: { in: ['ENROLLED', 'COMPLETED'] },
      },
      include: {
        student: true,
      },
      orderBy: { student: { student_code: 'asc' } },
    });

    const targetDateMidnight = targetDate
      ? new Date(
          Date.UTC(targetDate.getUTCFullYear(), targetDate.getUTCMonth(), targetDate.getUTCDate()),
        )
      : null;

    const filtered = enrollments.filter((e) => {
      if (isClassYearEnded) return true;
      if (targetDateMidnight) {
        if (e.left_at) {
          const leftAtMidnight = new Date(
            Date.UTC(e.left_at.getUTCFullYear(), e.left_at.getUTCMonth(), e.left_at.getUTCDate()),
          );
          if (targetDateMidnight >= leftAtMidnight) return false;
        }
        if (e.enrolled_at) {
          const enrolledAtMidnight = new Date(
            Date.UTC(
              e.enrolled_at.getUTCFullYear(),
              e.enrolled_at.getUTCMonth(),
              e.enrolled_at.getUTCDate(),
            ),
          );
          if (targetDateMidnight < enrolledAtMidnight) return false;
        }
      }
      return true;
    });

    return filtered.map((e) => ({
      _student_id: e.student.student_id,
      id: e.student.public_id || e.student.student_id.toString(),
      publicId: e.student.public_id,
      code: e.student.student_code,
      name: e.student.full_name,
      gender: e.student.gender,
      isTransferred: false,
      enrolledAt: e.enrolled_at ? new Date(e.enrolled_at).toISOString().slice(0, 10) : null,
      leftAt: e.left_at ? new Date(e.left_at).toISOString().slice(0, 10) : null,
    }));
  }

  /**
   * Get weekly assessment overview and active activity criteria querying live PostgreSQL
   */
  async getAssessmentOverview({ classId, week = '12/10 - 18/10/2026' }) {
    const targetClass = await this.resolveClass(classId);
    const students = await this.getEnrolledStudents(targetClass.class_id);

    // Fetch real active directed study activity from database
    const studyActivity = await prisma.educationalActivity.findFirst({
      where: { routine_slot: 'DIRECTED_STUDY', deleted_at: null },
      include: { content: { include: { goal: true } } },
    });

    const activeActivity = studyActivity
      ? {
          id: studyActivity.public_id || studyActivity.activity_id.toString(),
          title: studyActivity.title,
          timeSlot: '08:30 – 09:15',
          className: targetClass.name,
          criteria: {
            domain: studyActivity.content?.goal?.domain || 'Phát triển nhận thức',
            goal: `${studyActivity.content?.goal?.goal_code || 'MT 1'} - ${studyActivity.content?.goal?.title || ''}`,
            content: studyActivity.content?.title || studyActivity.title,
            objective: studyActivity.objective || '',
            preparation: studyActivity.preparation || '',
            procedure: studyActivity.procedure || '',
            expectedAssessment: studyActivity.evaluation_criteria || '',
          },
        }
      : null;

    // Fetch daily assessment records for students using internal _student_id
    const studentDbIds = students.map((s) => s._student_id);
    const dailyRecords = await prisma.dailyAssessment.findMany({
      where: {
        student_id: { in: studentDbIds },
      },
      orderBy: { assessment_date: 'desc' },
    });

    const dailyMap = new Map();
    dailyRecords.forEach((r) => {
      const sId = r.student_id.toString();
      if (!dailyMap.has(sId)) {
        dailyMap.set(sId, r);
      }
    });

    const studentList = students.map((s) => {
      const rec = dailyMap.get(s._student_id.toString());
      const isPass = rec ? rec.status === 'ACHIEVED' || rec.status === 'OUTSTANDING' : false;
      return {
        id: s.id,
        code: s.code,
        name: s.name,
        gender: s.gender,
        status: rec ? (isPass ? 'P' : 'N') : 'N',
        note: rec?.notes || '',
      };
    });

    const pCount = studentList.filter((s) => s.status === 'P').length;
    const nCount = studentList.filter((s) => s.status === 'N').length;

    // Fetch real scheduled activities for this class from database (sub_theme_activities)
    const scheduledRecords = await prisma.subThemeActivity.findMany({
      where: {
        class_id: targetClass.class_id,
      },
      include: {
        activity: {
          include: {
            content: {
              include: { goal: true },
            },
          },
        },
        sub_theme: true,
      },
      orderBy: [{ scheduled_date: 'asc' }, { order_index: 'asc' }],
    });

    const dayKeyMap = {
      MONDAY: 'T2',
      TUESDAY: 'T3',
      WEDNESDAY: 'T4',
      THURSDAY: 'T5',
      FRIDAY: 'T6',
      SATURDAY: 'T7',
      SUNDAY: 'CN',
    };

    const slotTimes = {
      ARRIVAL_PLAY: { start: '07:15', end: '08:00' },
      MORNING_EXERCISE: { start: '08:00', end: '08:30' },
      DIRECTED_STUDY: { start: '08:30', end: '09:15' },
      CORNER_PLAY: { start: '09:15', end: '10:15' },
      OUTDOOR_PLAY: { start: '10:15', end: '11:00' },
      AFTERNOON_ACTIVITY: { start: '14:00', end: '14:45' },
      RETURN_CHILD: { start: '15:30', end: '16:30' },
    };

    const slots = scheduledRecords.map((rec) => {
      const dayKey = dayKeyMap[rec.day_of_week] || 'T2';
      const times = slotTimes[rec.routine_slot] || { start: '08:30', end: '09:15' };
      const dateStr = rec.scheduled_date ? rec.scheduled_date.toISOString().slice(0, 10) : '';
      const dateFormatted = dateStr ? `${dateStr.slice(8, 10)}/${dateStr.slice(5, 7)}` : '';
      const act = rec.activity;
      const content = act?.content;
      const goal = content?.goal;

      return {
        id: rec.id.toString(),
        activityId: act?.public_id || rec.activity_id.toString(),
        day: dayKey,
        dayKey,
        routineSlot: rec.routine_slot,
        startTime: times.start,
        endTime: times.end,
        title: act?.title || '',
        shortTitle: act?.title || '',
        date: dateFormatted,
        fullDate: dateStr,
        status: rec.status,
        statusLabel: rec.status === 'COMPLETED' ? 'Đã hoàn thành' : 'Đã xếp lịch',
        domain: goal?.domain || '',
        domainLabel: goal?.domain ? DOMAIN_LABELS[goal.domain] || goal.domain : '',
        goalCode: goal?.goal_code || '',
        goalTitle: goal?.title || '',
        indicatorCode: goal?.indicator_code || '',
        contentTitle: content?.title || '',
        objective: act?.objective || '',
        planObjective: act?.objective || '',
        preparation: act?.preparation || '',
        procedure: act?.procedure || '',
        evaluationCriteria: act?.evaluation_criteria || '',
        evaluation_criteria: act?.evaluation_criteria || '',
        criteria: act
          ? {
              domain: goal?.domain || '',
              domainLabel: goal?.domain ? DOMAIN_LABELS[goal.domain] || goal.domain : '',
              goal: goal?.goal_code ? `${goal.goal_code} - ${goal.title || ''}` : '',
              goalCode: goal?.goal_code || '',
              goalTitle: goal?.title || '',
              indicator: goal?.indicator_code || '',
              indicatorCode: goal?.indicator_code || '',
              content: content?.title || '',
              objective: act.objective || '',
              planObjective: act.objective || '',
              preparation: act.preparation || '',
              procedure: act.procedure || '',
              expectedAssessment: act.evaluation_criteria || '',
              evaluationCriteria: act.evaluation_criteria || '',
            }
          : null,
      };
    });

    return {
      classInfo: {
        id: targetClass.public_id || targetClass.class_id.toString(),
        name: targetClass.name,
        academicYear: targetClass.school_year?.name || 'Năm học 2026–2027',
        studentCount: students.length,
        weekLabel: week || 'Tuần 12/10 – 16/10/2026',
        dateRange: '12/10/2026 – 16/10/2026',
      },
      stats: {
        totalStudents: students.length,
        pCount,
        nCount,
      },
      activeActivity,
      days: TIMETABLE_DAYS,
      slots,
      students: studentList,
    };
  }

  async resolveClassStudentIds(classId) {
    if (!classId) return null;
    try {
      const targetClass = await this.resolveClass(classId);
      const enrollments = await prisma.studentEnrollment.findMany({
        where: { class_id: targetClass.class_id, left_at: null },
        select: { student_id: true },
      });
      return enrollments.map((e) => e.student_id);
    } catch {
      return null;
    }
  }

  async resolveSlotAndActivity({ classId, slotId, activityId, date }) {
    let targetActivityId = null;
    let targetSlotId = null;
    let targetClass = null;

    if (classId) {
      try {
        targetClass = await this.resolveClass(classId);
      } catch {}
    }

    const hasNumericSlotId = Boolean(slotId && !isNaN(Number(slotId)));
    if (hasNumericSlotId) {
      try {
        const subSlot = await prisma.subThemeActivity.findFirst({
          where: {
            id: BigInt(slotId),
            ...(targetClass ? { class_id: targetClass.class_id } : {}),
          },
        });
        if (subSlot) {
          targetSlotId = subSlot.id;
          if (subSlot.activity_id) {
            targetActivityId = subSlot.activity_id;
          }
        }
      } catch {}
    }

    if (activityId && !targetActivityId) {
      const strId = String(activityId).trim();
      const isNum = typeof activityId === 'number' || /^\d+$/.test(strId);
      const isUuidFormat = isUuid(strId);

      const orConditions = [];
      if (isNum) orConditions.push({ activity_id: BigInt(strId) });
      if (isUuidFormat) orConditions.push({ public_id: strId });

      if (orConditions.length > 0) {
        const act = await prisma.educationalActivity.findFirst({
          where: {
            OR: orConditions,
            deleted_at: null,
          },
        });
        if (act) {
          targetActivityId = act.activity_id;
        } else if (isNum && !targetSlotId && !hasNumericSlotId) {
          try {
            const subSlot = await prisma.subThemeActivity.findFirst({
              where: {
                id: BigInt(strId),
                ...(targetClass ? { class_id: targetClass.class_id } : {}),
              },
            });
            if (subSlot) {
              targetSlotId = subSlot.id;
              if (subSlot.activity_id) {
                targetActivityId = subSlot.activity_id;
              }
            }
          } catch {}
        }
      }
    }

    if (!targetSlotId && !hasNumericSlotId && targetActivityId && targetClass && date) {
      try {
        const matchedSlot = await prisma.subThemeActivity.findFirst({
          where: {
            class_id: targetClass.class_id,
            activity_id: targetActivityId,
            scheduled_date: date,
          },
          orderBy: { id: 'asc' },
        });
        if (matchedSlot) {
          targetSlotId = matchedSlot.id;
        }
      } catch {}
    }

    return { targetSlotId, targetActivityId };
  }

  /**
   * Save assessment results for students into PostgreSQL
   */
  async saveAssessmentRecords({ classId, slotId, activityId, date, records, evaluatedBy = 40n }) {
    const today = parseAssessmentDate(date);
    let savedCount = 0;

    let { targetSlotId, targetActivityId } = await this.resolveSlotAndActivity({
      classId,
      slotId,
      activityId,
      date: today,
    });

    if (!targetActivityId) {
      const firstActivity = await prisma.educationalActivity.findFirst({
        where: { deleted_at: null },
        orderBy: { activity_id: 'asc' },
      });
      if (firstActivity) {
        targetActivityId = firstActivity.activity_id;
      } else {
        let content = await prisma.educationalContent.findFirst({
          where: { deleted_at: null },
          select: { content_id: true },
        });
        if (!content) {
          const firstGoal = await prisma.educationalGoal.findFirst({
            where: { deleted_at: null },
            select: { goal_id: true },
          });
          if (firstGoal) {
            content = await prisma.educationalContent.create({
              data: {
                goal_id: firstGoal.goal_id,
                title: 'Nội dung giáo dục thường nhật',
              },
            });
          }
        }
        if (content) {
          const created = await prisma.educationalActivity.create({
            data: {
              content_id: content.content_id,
              title: 'Hoạt động học tập và sinh hoạt hàng ngày',
              routine_slot: 'DIRECTED_STUDY',
            },
          });
          targetActivityId = created.activity_id;
        }
      }
    }

    if (!targetActivityId) {
      throw new BadRequest('Không xác định được hoạt động giáo dục cho tiết học này.');
    }

    if (Array.isArray(records) && records.length > 0) {
      const rawIds = records.map((r) => String(r.studentId || r.id).trim()).filter(Boolean);
      const numericIds = rawIds.filter((id) => /^\d+$/.test(id)).map((id) => BigInt(id));
      const uuidIds = rawIds.filter((id) => isUuid(id));
      const otherCodeIds = rawIds.filter((id) => !/^\d+$/.test(id) && !isUuid(id));

      const orConditions = [];
      if (numericIds.length > 0) orConditions.push({ student_id: { in: numericIds } });
      if (uuidIds.length > 0) orConditions.push({ public_id: { in: uuidIds } });
      if (otherCodeIds.length > 0) orConditions.push({ student_code: { in: otherCodeIds } });

      const matchedStudents =
        orConditions.length > 0
          ? await prisma.student.findMany({
              where: {
                OR: orConditions,
                deleted_at: null,
              },
              select: { student_id: true, public_id: true, student_code: true },
            })
          : [];

      const studentIdMap = new Map();
      matchedStudents.forEach((st) => {
        studentIdMap.set(st.student_id.toString(), st.student_id);
        if (st.public_id) studentIdMap.set(st.public_id, st.student_id);
        if (st.student_code) studentIdMap.set(st.student_code, st.student_id);
      });

      const evalAccountId = await this.resolveEvaluatorAccountId(evaluatedBy, classId);

      for (const rec of records) {
        const rawId = String(rec.studentId || rec.id).trim();
        const sId = studentIdMap.get(rawId) || (/^\d+$/.test(rawId) ? BigInt(rawId) : null);
        if (!sId) continue;

        let status = ['ACHIEVED', 'NOT_ACHIEVED', 'OUTSTANDING'].includes(rec.status)
          ? rec.status
          : rec.status === 'N'
            ? 'NOT_ACHIEVED'
            : 'ACHIEVED';

        // Nghiệp vụ: Bé nghỉ học không cho phép đánh giá đạt hoặc vượt trội
        let att = null;
        try {
          att = await prisma.attendance.findFirst({
            where: {
              student_id: sId,
              date: today,
              status: { in: ['EXCUSED_ABSENCE', 'UNEXCUSED_ABSENCE'] },
              deleted_at: null,
            },
          });
        } catch (attErr) {
          logger.warn(
            { err: attErr.message },
            '[saveAssessmentRecords] Could not check attendance',
          );
        }
        if (att && (status === 'ACHIEVED' || status === 'OUTSTANDING')) {
          status = 'NOT_ACHIEVED';
        }

        const autoNotes = new Set([
          'Con đạt yêu cầu',
          'Con xuất sắc',
          'Cần cô hỗ trợ thêm',
          'Nghỉ học',
          'Nghỉ có phép',
          'Nghỉ không phép',
        ]);
        const incomingNote = String(rec.note || '').trim();
        const isStaleAutoNote = autoNotes.has(incomingNote);
        const defaultNote = att
          ? att.status === 'EXCUSED_ABSENCE'
            ? 'Nghỉ có phép'
            : att.status === 'UNEXCUSED_ABSENCE'
              ? 'Nghỉ không phép'
              : 'Nghỉ học'
          : status === 'ACHIEVED'
            ? 'Con đạt yêu cầu'
            : status === 'OUTSTANDING'
              ? 'Con xuất sắc'
              : 'Cần cô hỗ trợ thêm';
        const rawNote = !incomingNote || isStaleAutoNote ? defaultNote : incomingNote;
        const safeNote = String(rawNote || '')
          .trim()
          .slice(0, 250);

        if (targetSlotId) {
          await prisma.dailyAssessment.upsert({
            where: {
              student_id_sub_theme_activity_id: {
                student_id: sId,
                sub_theme_activity_id: targetSlotId,
              },
            },
            update: {
              activity_id: targetActivityId,
              assessment_date: today,
              status,
              notes: safeNote,
              evaluated_by: evalAccountId,
              updated_at: new Date(),
            },
            create: {
              student_id: sId,
              activity_id: targetActivityId,
              sub_theme_activity_id: targetSlotId,
              assessment_date: today,
              status,
              notes: safeNote,
              evaluated_by: evalAccountId,
            },
          });
        } else {
          const existingUnlinked = await prisma.dailyAssessment.findFirst({
            where: {
              student_id: sId,
              activity_id: targetActivityId,
              assessment_date: today,
              sub_theme_activity_id: null,
            },
          });
          if (existingUnlinked) {
            await prisma.dailyAssessment.update({
              where: { daily_assessment_id: existingUnlinked.daily_assessment_id },
              data: {
                status,
                notes: safeNote,
                evaluated_by: evalAccountId,
                updated_at: new Date(),
              },
            });
          } else {
            await prisma.dailyAssessment.create({
              data: {
                student_id: sId,
                activity_id: targetActivityId,
                assessment_date: today,
                status,
                notes: safeNote,
                evaluated_by: evalAccountId,
              },
            });
          }
        }
        savedCount++;
      }
    }

    const slotToComplete =
      targetSlotId || (slotId && !isNaN(Number(slotId)) ? BigInt(slotId) : null);
    if (slotToComplete) {
      try {
        await prisma.subThemeActivity.update({
          where: { id: slotToComplete },
          data: { status: 'COMPLETED' },
        });
      } catch {}
    }

    return {
      success: true,
      message: 'Lưu đánh giá thành công vào cơ sở dữ liệu',
      savedCount,
    };
  }

  /**
   * Delete assessment records for an activity / slot
   */
  async clearAssessmentRecords({ classId, slotId, activityId, date }) {
    const today = parseAssessmentDate(date);
    const { targetSlotId, targetActivityId } = await this.resolveSlotAndActivity({
      classId,
      slotId,
      activityId,
      date: today,
    });

    if (targetSlotId) {
      await prisma.dailyAssessment.deleteMany({
        where: {
          sub_theme_activity_id: targetSlotId,
        },
      });
    } else if (targetActivityId) {
      const classStudentIds = await this.resolveClassStudentIds(classId);
      await prisma.dailyAssessment.deleteMany({
        where: {
          activity_id: targetActivityId,
          assessment_date: today,
          ...(classStudentIds ? { student_id: { in: classStudentIds } } : {}),
        },
      });
    }

    const slotToReset = targetSlotId || (slotId && !isNaN(Number(slotId)) ? BigInt(slotId) : null);
    if (slotToReset) {
      try {
        await prisma.subThemeActivity.update({
          where: { id: slotToReset },
          data: { status: 'SCHEDULED' },
        });
      } catch {}
    }

    return {
      success: true,
      message: 'Đã xóa toàn bộ đánh giá của tiết này',
    };
  }

  /**
   * Get saved assessment records for a specific slot/activity and date
   */
  async getSlotAssessmentRecords({ classId, slotId, activityId, date }) {
    const today = parseAssessmentDate(date);
    const { targetSlotId, targetActivityId } = await this.resolveSlotAndActivity({
      classId,
      slotId,
      activityId,
      date: today,
    });

    if (!targetSlotId && !targetActivityId) {
      return { records: [] };
    }

    const whereClause = targetSlotId
      ? { sub_theme_activity_id: targetSlotId }
      : {
          activity_id: targetActivityId,
          assessment_date: today,
          ...(await (async () => {
            const ids = await this.resolveClassStudentIds(classId);
            return ids ? { student_id: { in: ids } } : {};
          })()),
        };

    const records = await prisma.dailyAssessment.findMany({
      where: whereClause,
      include: {
        student: {
          select: {
            student_id: true,
            public_id: true,
            student_code: true,
          },
        },
      },
    });

    return {
      records: records.map((r) => ({
        studentId:
          r.student?.public_id || r.student?.student_id?.toString() || r.student_id?.toString(),
        studentCode: r.student?.student_code,
        status: r.status,
        note: r.notes || '',
      })),
    };
  }

  /**
   * Get Monthly Assessments (Sổ Bé Ngoan) querying live PostgreSQL
   */
  async getMonthlyAssessments({ classId, month, year }) {
    const targetClass = await this.resolveClass(classId);

    // Find the latest month that has assessment records for this class
    const latestRecord = await prisma.monthlyAssessment.findFirst({
      where: {
        class_id: targetClass.class_id,
      },
      select: { month: true, year: true },
      orderBy: [{ year: 'desc' }, { month: 'desc' }],
    });

    const now = new Date();
    const prevMonth = now.getMonth() === 0 ? 12 : now.getMonth();
    const prevYear = now.getMonth() === 0 ? now.getFullYear() - 1 : now.getFullYear();

    // Ngày bắt đầu năm học (theo school_year)
    let startYear = 2026;
    if (targetClass.school_year?.start_date) {
      startYear = new Date(targetClass.school_year.start_date).getUTCFullYear();
    } else if (targetClass.school_year?.name) {
      const m = String(targetClass.school_year.name).match(/(\d{4})/);
      if (m) startYear = parseInt(m[1], 10);
    }
    const endYear = startYear + 1;

    const syStartDate = targetClass.school_year?.start_date
      ? new Date(targetClass.school_year.start_date)
      : new Date(startYear, 8, 7);

    const numMonth = month ? Number(month) : latestRecord ? latestRecord.month : 9;
    const numYear = year ? Number(year) : latestRecord ? latestRecord.year : startYear;

    // Xây dựng danh sách 9 tháng học kỳ (mỗi tháng gồm đúng 4 tuần trọn vẹn = 28 ngày)
    const ACADEMIC_MONTHS = [
      { month: 9, year: startYear, label: `Tháng 9/${startYear}` },
      { month: 10, year: startYear, label: `Tháng 10/${startYear}` },
      { month: 11, year: startYear, label: `Tháng 11/${startYear}` },
      { month: 12, year: startYear, label: `Tháng 12/${startYear}` },
      { month: 1, year: endYear, label: `Tháng 1/${endYear}` },
      { month: 2, year: endYear, label: `Tháng 2/${endYear}` },
      { month: 3, year: endYear, label: `Tháng 3/${endYear}` },
      { month: 4, year: endYear, label: `Tháng 4/${endYear}` },
      { month: 5, year: endYear, label: `Tháng 5/${endYear}` },
    ];

    const academicMonthsMap = {};
    let cursorStart = new Date(syStartDate);
    cursorStart.setHours(0, 0, 0, 0);

    ACADEMIC_MONTHS.forEach((mObj) => {
      const key = `${mObj.year}-${mObj.month}`;
      const weeks = {};
      const weeksList = [];
      const mStart = new Date(cursorStart);

      for (let w = 1; w <= 4; w++) {
        const wStart = new Date(cursorStart);
        wStart.setHours(0, 0, 0, 0);

        const wEnd = new Date(cursorStart);
        wEnd.setDate(wStart.getDate() + 6);
        wEnd.setHours(23, 59, 59, 999);

        const sDay = String(wStart.getDate()).padStart(2, '0');
        const sMonth = String(wStart.getMonth() + 1).padStart(2, '0');
        const sYear = wStart.getFullYear();
        const eDay = String(wEnd.getDate()).padStart(2, '0');
        const eMonth = String(wEnd.getMonth() + 1).padStart(2, '0');
        const eYear = wEnd.getFullYear();

        const weekInfo = {
          week: w,
          start: wStart,
          end: wEnd,
          startDateStr: `${sDay}/${sMonth}/${sYear}`,
          endDateStr: `${eDay}/${eMonth}/${eYear}`,
          shortLabel: `${sDay}/${sMonth} – ${eDay}/${eMonth}`,
          rangeText: `Từ ngày ${sDay}/${sMonth}/${sYear} đến ngày ${eDay}/${eMonth}/${eYear}`,
        };

        weeks[w] = weekInfo;
        weeksList.push(weekInfo);
        cursorStart.setDate(cursorStart.getDate() + 7);
      }

      const mEnd = new Date(weeks[4].end);
      academicMonthsMap[key] = {
        month: mObj.month,
        year: mObj.year,
        label: mObj.label,
        start: mStart,
        end: mEnd,
        weeks,
        weeksList,
      };
    });

    const activeAcademicMonth =
      academicMonthsMap[`${numYear}-${numMonth}`] ||
      academicMonthsMap[`${startYear}-9`] ||
      academicMonthsMap[Object.keys(academicMonthsMap)[0]];
    const monthStart = activeAcademicMonth.start;
    const monthEnd = activeAcademicMonth.end;
    const isEnded = monthEnd < now;
    const totalWeeks = 4;
    const weekRanges = activeAcademicMonth.weeks;

    const students = await this.getEnrolledStudents(targetClass.class_id);
    const studentDbIds = students.map((s) => s._student_id);
    const [dbAssessments, allMonthlyEnrs, publishedPeriods] = await Promise.all([
      prisma.monthlyAssessment.findMany({
        where: {
          student_id: { in: studentDbIds },
          month: numMonth,
          year: numYear,
        },
      }),
      prisma.studentEnrollment.findMany({
        where: {
          student_id: { in: studentDbIds },
          class: {
            school_year_id: targetClass.school_year_id || undefined,
          },
        },
        include: {
          class: {
            select: {
              class_id: true,
              name: true,
              teacher_classes: {
                where: { left_at: null },
                include: {
                  teacher: { select: { full_name: true } },
                },
              },
            },
          },
        },
        orderBy: { enrolled_at: 'asc' },
      }),
      prisma.monthlyAssessment.findMany({
        where: {
          student_id: { in: studentDbIds },
          is_published: true,
        },
        distinct: ['month', 'year'],
        select: { month: true, year: true },
      }),
    ]);

    const monthlyEnrMap = new Map();
    allMonthlyEnrs.forEach((se) => {
      const k = se.student_id.toString();
      if (!monthlyEnrMap.has(k)) monthlyEnrMap.set(k, []);
      monthlyEnrMap.get(k).push(se);
    });

    const assessmentMap = new Map();
    dbAssessments.forEach((item) => {
      assessmentMap.set(item.student_id.toString(), item);
    });

    const attendances = await prisma.attendance.findMany({
      where: {
        student_id: { in: studentDbIds },
        date: { gte: monthStart, lte: monthEnd },
        deleted_at: null,
      },
      select: { student_id: true, date: true, status: true },
    });

    const dailyAssessments = await prisma.dailyAssessment.findMany({
      where: {
        student_id: { in: studentDbIds },
        assessment_date: { gte: monthStart, lte: monthEnd },
      },
      include: {
        activity: {
          include: {
            content: {
              select: { goal_id: true },
            },
          },
        },
      },
    });

    // Helper: phân loại ngày học vào tuần 1..4 của tháng học kỳ
    const getWeekOfMonth = (date) => {
      if (!date) return 0;
      const d = new Date(date);
      for (let w = 1; w <= 4; w++) {
        if (d >= weekRanges[w].start && d <= weekRanges[w].end) {
          return w;
        }
      }
      return 0;
    };

    // Query planned activities in this month for targetClass and any old classes of transferred students
    const allEnrolledClassIds = [
      ...new Set([
        targetClass.class_id,
        ...allMonthlyEnrs.map((se) => se.class_id).filter(Boolean),
      ]),
    ];
    const plannedActivities = await prisma.subThemeActivity.findMany({
      where: {
        class_id: { in: allEnrolledClassIds },
        scheduled_date: { gte: monthStart, lte: monthEnd },
      },
      include: {
        activity: {
          include: {
            content: {
              select: { goal_id: true },
            },
          },
        },
      },
    });

    const weekDistinctGoalsByClass = new Map();
    const ensureClassGoalMap = (cid) => {
      const k = String(cid);
      if (!weekDistinctGoalsByClass.has(k)) {
        weekDistinctGoalsByClass.set(k, { 1: new Set(), 2: new Set(), 3: new Set(), 4: new Set() });
      }
      return weekDistinctGoalsByClass.get(k);
    };
    plannedActivities.forEach((pa) => {
      const w = getWeekOfMonth(pa.scheduled_date);
      const gid = pa.activity?.content?.goal_id;
      if (w >= 1 && w <= 4 && gid) {
        ensureClassGoalMap(pa.class_id)[w].add(gid.toString());
      }
    });
    dailyAssessments.forEach((da) => {
      const w = getWeekOfMonth(da.assessment_date);
      const gid = da.goal_id ? da.goal_id.toString() : da.activity?.content?.goal_id?.toString();
      const cid = da.activity?.class_id || targetClass.class_id;
      if (w >= 1 && w <= 4 && gid) {
        ensureClassGoalMap(cid)[w].add(gid);
      }
    });

    // Fetch real health assessments from PostgreSQL for all enrolled students
    const healthAssessments = await prisma.healthAssessment.findMany({
      where: {
        student_id: { in: studentDbIds },
        deleted_at: null,
      },
      orderBy: { assessment_date: 'asc' },
    });

    // Fetch curriculum sub-themes for this class's school year and age group
    let subThemes = [];
    try {
      subThemes = await prisma.subTheme.findMany({
        where: {
          theme: {
            school_year_id: targetClass.school_year_id || undefined,
            age_group: targetClass.age_group || undefined,
          },
        },
        include: { theme: true },
        orderBy: { start_date: 'asc' },
      });
      if (subThemes.length === 0) {
        subThemes = await prisma.subTheme.findMany({
          include: { theme: true },
          orderBy: { start_date: 'asc' },
        });
      }
    } catch (err) {
      logger.warn({ err: err?.message }, 'Could not query subThemes for assessment');
    }

    const resolveHealthAssessmentStatus = (h) => {
      if (!h)
        return {
          status: 'Chưa đánh giá',
          dateStr: '',
          heightStatus: 'Chưa đánh giá',
          weightStatus: 'Chưa đánh giá',
          height: null,
          weight: null,
        };
      const d = new Date(h.assessment_date);
      const pad = (n) => String(n).padStart(2, '0');
      const dStr = `${pad(d.getUTCDate())}/${pad(d.getUTCMonth() + 1)}/${d.getUTCFullYear()}`;
      const evalResult = getClassificationFromZScores({
        heightZ: h.height_for_age_zscore,
        weightZ: h.weight_for_age_zscore,
        bmiZ: h.bmi_for_age_zscore,
        bmiVal: h.bmi,
      });

      let heightStatus = 'Đạt chuẩn';
      const hz = h.height_for_age_zscore != null ? Number(h.height_for_age_zscore) : null;
      if (hz != null && !isNaN(hz)) {
        if (hz < -3) heightStatus = 'Thấp còi độ 2 (nặng)';
        else if (hz < -2) heightStatus = 'Thấp còi độ 1';
        else if (hz > 2) heightStatus = 'Cao hơn tuổi';
      }

      let weightStatus = 'Đạt chuẩn';
      const bz = h.bmi_for_age_zscore != null ? Number(h.bmi_for_age_zscore) : null;
      const wz = h.weight_for_age_zscore != null ? Number(h.weight_for_age_zscore) : null;
      if (bz != null && !isNaN(bz)) {
        if (bz > 3) weightStatus = 'Béo phì';
        else if (bz > 2) weightStatus = 'Thừa cân';
        else if (bz > 1.5 && (wz == null || wz > 1.5)) weightStatus = 'Nguy cơ thừa cân';
        else if (bz < -3) weightStatus = 'Gầy còm nặng';
        else if (bz < -2) weightStatus = 'Gầy còm';
      }
      if (weightStatus === 'Đạt chuẩn' && wz != null && !isNaN(wz)) {
        if (wz < -3) weightStatus = 'Suy dinh dưỡng nặng';
        else if (wz < -2) weightStatus = 'Suy dinh dưỡng nhẹ cân';
        else if (wz > 2) weightStatus = 'Cân nặng cao hơn tuổi';
      }

      return {
        status: evalResult.label,
        heightStatus,
        weightStatus,
        height: h.height ? Number(h.height) : null,
        weight: h.weight ? Number(h.weight) : null,
        dateStr: dStr,
      };
    };

    const hasRealActivityData = attendances.length > 0 || dailyAssessments.length > 0;

    const buildWeeklyStat = (
      present,
      totalAtt = 5,
      achieved = 0,
      totalGoals = 0,
      healthInfo = {},
    ) => {
      const tA = Number(totalAtt || 5);
      const p = Math.min(Number(present ?? 0), tA);
      const tG = Number(totalGoals || 0);
      const a = Math.min(Number(achieved ?? 0), tG > 0 ? tG : Number(achieved ?? 0));
      return {
        attendancePresent: p,
        attendanceTotal: tA,
        attendanceRate: Math.min(100, Math.round((p / tA) * 100)),
        goalsAchieved: a,
        goalsTotal: tG,
        goalsRate: tG > 0 ? Math.min(100, Math.round((a / tG) * 100)) : 0,
        hasPlanThisWeek: tG > 0,
        healthStatus: healthInfo.healthStatus || 'Bình thường',
        heightStatus: healthInfo.heightStatus || 'Đạt chuẩn',
        weightStatus: healthInfo.weightStatus || 'Đạt chuẩn',
        height: healthInfo.height ?? null,
        weight: healthInfo.weight ?? null,
        heightZ: healthInfo.heightZ ?? null,
        weightZ: healthInfo.weightZ ?? null,
        bmiZ: healthInfo.bmiZ ?? null,
        healthSourceLabel: healthInfo.healthSourceLabel || '',
        healthExamDate: healthInfo.healthExamDate || null,
        examDateVN: healthInfo.examDateVN || null,
        hasHealthCheckThisWeek: Boolean(healthInfo.hasHealthCheckThisWeek),
      };
    };

    const studentList = students.map((s, idx) => {
      const sIdStr = s._student_id.toString();
      const existing = assessmentMap.get(sIdStr);
      const sEnrs = monthlyEnrMap.get(sIdStr) || [];

      const getWeekEnrollment = (w) => {
        const r = weekRanges[w];
        if (!r) return null;
        const wMid = new Date((r.start.getTime() + r.end.getTime()) / 2);
        return (
          sEnrs.find((se) => {
            const eD = se.enrolled_at ? new Date(se.enrolled_at) : null;
            const lD = se.left_at ? new Date(se.left_at) : null;
            return (!eD || eD <= wMid) && (!lD || lD > wMid);
          }) || null
        );
      };

      const weekSources = {};
      for (let w = 1; w <= 4; w++) {
        const matched = getWeekEnrollment(w);
        if (matched?.class) {
          const teacherName = matched.class.teacher_classes?.[0]?.teacher?.full_name || null;
          weekSources[`week${w}`] = {
            classId: matched.class.class_id.toString(),
            className: matched.class.name,
            isOldClass: matched.class.class_id !== targetClass.class_id,
            teacherName,
          };
        } else {
          weekSources[`week${w}`] = {
            classId: targetClass.class_id.toString(),
            className: targetClass.name,
            isOldClass: false,
            teacherName: null,
          };
        }
      }
      const hasOldClassWeek = Object.values(weekSources).some((ws) => ws.isOldClass);
      const currentEnr = sEnrs.find((se) => se.class_id === targetClass.class_id);
      const transferMeta = hasOldClassWeek
        ? {
            isTransferredStudent: true,
            fromClassName:
              Object.values(weekSources).find((ws) => ws.isOldClass)?.className || null,
            transferDate: currentEnr?.enrolled_at
              ? new Date(currentEnr.enrolled_at).toISOString().slice(0, 10)
              : null,
          }
        : { isTransferredStudent: false, fromClassName: null, transferDate: null };

      // Student actual attendance by week
      const sAtt = attendances.filter((a) => a.student_id.toString() === sIdStr);
      const sAss = dailyAssessments.filter((a) => a.student_id.toString() === sIdStr);
      const sHealth = healthAssessments.filter((h) => h.student_id.toString() === sIdStr);

      const resolveWeekHealth = (w) => {
        const range = weekRanges[w];
        if (!range) {
          return {
            healthStatus: 'Bình thường',
            heightStatus: 'Đạt chuẩn',
            weightStatus: 'Đạt chuẩn',
            healthSourceLabel: '',
          };
        }
        const inWeek = sHealth.filter((h) => {
          const dt = new Date(h.assessment_date);
          return dt >= range.start && dt <= range.end;
        });

        if (inWeek.length > 0) {
          const latest = inWeek[inWeek.length - 1];
          const res = resolveHealthAssessmentStatus(latest);
          return {
            healthStatus: res.status,
            heightStatus: res.heightStatus,
            weightStatus: res.weightStatus,
            height: res.height,
            weight: res.weight,
            heightZ: latest.height_for_age_zscore ? Number(latest.height_for_age_zscore) : null,
            weightZ: latest.weight_for_age_zscore ? Number(latest.weight_for_age_zscore) : null,
            bmiZ: latest.bmi_for_age_zscore ? Number(latest.bmi_for_age_zscore) : null,
            healthExamDate: latest.assessment_date
              ? new Date(latest.assessment_date).toISOString().slice(0, 10)
              : null,
            examDateVN: res.dateStr,
            hasHealthCheckThisWeek: true,
            healthSourceLabel: `Đo ngày ${res.dateStr} - Tuần ${w}`,
          };
        }

        // Lấy lần đo gần nhất trước đó (tính đến cuối tuần này)
        const previous = sHealth.filter((h) => new Date(h.assessment_date) <= range.end);
        if (previous.length > 0) {
          const latestPrev = previous[previous.length - 1];
          const res = resolveHealthAssessmentStatus(latestPrev);
          return {
            healthStatus: res.status,
            heightStatus: res.heightStatus,
            weightStatus: res.weightStatus,
            height: res.height,
            weight: res.weight,
            heightZ: latestPrev.height_for_age_zscore
              ? Number(latestPrev.height_for_age_zscore)
              : null,
            weightZ: latestPrev.weight_for_age_zscore
              ? Number(latestPrev.weight_for_age_zscore)
              : null,
            bmiZ: latestPrev.bmi_for_age_zscore ? Number(latestPrev.bmi_for_age_zscore) : null,
            healthExamDate: latestPrev.assessment_date
              ? new Date(latestPrev.assessment_date).toISOString().slice(0, 10)
              : null,
            examDateVN: res.dateStr,
            hasHealthCheckThisWeek: false,
            healthSourceLabel: `Tuần ${w} không đo - Kế thừa lần đo gần nhất ngày ${res.dateStr}`,
          };
        }

        return {
          healthStatus: 'Chưa đánh giá',
          heightStatus: 'Chưa đánh giá',
          weightStatus: 'Chưa đánh giá',
          height: null,
          weight: null,
          heightZ: null,
          weightZ: null,
          bmiZ: null,
          healthExamDate: null,
          examDateVN: null,
          hasHealthCheckThisWeek: false,
          healthSourceLabel: 'Chưa có đợt đo',
        };
      };

      const weekAttCounts = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
      sAtt.forEach((a) => {
        if (a.status === 'PRESENT') {
          const w = getWeekOfMonth(a.date);
          if (w >= 1 && w <= 5) {
            weekAttCounts[w] = (weekAttCounts[w] || 0) + 1;
          }
        }
      });

      const weekAchievedGoalSets = { 1: new Set(), 2: new Set(), 3: new Set(), 4: new Set() };
      sAss.forEach((a) => {
        if (a.status === 'ACHIEVED' || a.status === 'OUTSTANDING') {
          const w = getWeekOfMonth(a.assessment_date);
          const gid = a.goal_id ? a.goal_id.toString() : a.activity?.content?.goal_id?.toString();
          if (w >= 1 && w <= 4 && gid) {
            weekAchievedGoalSets[w].add(gid);
          }
        }
      });

      const getWeekGoalsAchieved = (w) => weekAchievedGoalSets[w]?.size || 0;
      const getWeekGoalsTotal = (w) => {
        const cid = weekSources[`week${w}`]?.classId || targetClass.class_id.toString();
        const planned = weekDistinctGoalsByClass.get(cid)?.[w]?.size || 0;
        if (planned > 0) return planned;
        return weekAchievedGoalSets[w]?.size || 0;
      };

      const w1Health = resolveWeekHealth(1);
      const w2Health = resolveWeekHealth(2);
      const w3Health = resolveWeekHealth(3);
      const w4Health = resolveWeekHealth(4);

      const isEnrolledInWeek = (w) => {
        const wR = weekRanges[w];
        if (!wR) return false;
        if (s.enrolledAt) {
          const enrD = new Date(s.enrolledAt);
          if (enrD > wR.end) return false;
        }
        if (s.leftAt) {
          const leftD = new Date(s.leftAt);
          if (leftD < wR.start) return false;
        }
        return true;
      };

      const getWeekStat = (w, healthObj, fallbackPresent = 0, fallbackAchieved = 0) => {
        const wasInAnyClass = isEnrolledInWeek(w) || Boolean(weekSources[`week${w}`]?.isOldClass);
        if (!wasInAnyClass) {
          return buildWeeklyStat(0, 0, 0, 0, {
            healthStatus: 'Chưa vào lớp',
            heightStatus: 'Chưa vào lớp',
            weightStatus: 'Chưa vào lớp',
            healthSourceLabel: 'Chưa vào lớp',
          });
        }
        return buildWeeklyStat(
          weekAttCounts[w] || fallbackPresent,
          5,
          getWeekGoalsAchieved(w) || fallbackAchieved,
          getWeekGoalsTotal(w) || (fallbackAchieved ? 4 : 0),
          healthObj,
        );
      };

      if (existing) {
        const w1R =
          (isEnrolledInWeek(1) || weekSources.week1?.isOldClass) && Boolean(existing.week_1_rose);
        const w2R =
          (isEnrolledInWeek(2) || weekSources.week2?.isOldClass) && Boolean(existing.week_2_rose);
        const w3R =
          (isEnrolledInWeek(3) || weekSources.week3?.isOldClass) && Boolean(existing.week_3_rose);
        const w4R =
          (isEnrolledInWeek(4) || weekSources.week4?.isOldClass) && Boolean(existing.week_4_rose);
        const count = (w1R ? 1 : 0) + (w2R ? 1 : 0) + (w3R ? 1 : 0) + (w4R ? 1 : 0);

        return {
          id: s.id,
          code: s.code,
          name: s.name,
          gender: s.gender,
          enrolledAt: s.enrolledAt,
          leftAt: s.leftAt,
          weekSources,
          ...transferMeta,
          week1Rose: w1R,
          week2Rose: w2R,
          week3Rose: w3R,
          week4Rose: w4R,
          week5Rose: false,
          rosesCount: count,
          isLotus: count >= 4,
          teacherNotes: existing.teacher_notes || '',
          isPublished: Boolean(existing.is_published),
          parentFeedback: existing.parent_feedback || null,
          feedbackAt: existing.feedback_at ? existing.feedback_at.toISOString() : null,
          feedbackBy: existing.feedback_by ? 'Phụ huynh' : null,
          weeklyStats: {
            week1: getWeekStat(
              1,
              w1Health,
              existing.week_1_rose ? 5 : 4,
              existing.week_1_rose ? 4 : 3,
            ),
            week2: getWeekStat(
              2,
              w2Health,
              existing.week_2_rose ? 5 : 4,
              existing.week_2_rose ? 4 : 3,
            ),
            week3: getWeekStat(
              3,
              w3Health,
              existing.week_3_rose ? 5 : 4,
              existing.week_3_rose ? 4 : 3,
            ),
            week4: getWeekStat(
              4,
              w4Health,
              existing.week_4_rose ? 5 : 4,
              existing.week_4_rose ? 4 : 3,
            ),
          },
        };
      }

      if (!isEnded) {
        // Month has NOT ended yet (e.g. Month 11 or future): not yet evaluated
        return {
          id: s.id,
          code: s.code,
          name: s.name,
          gender: s.gender,
          enrolledAt: s.enrolledAt,
          leftAt: s.leftAt,
          week1Rose: false,
          week2Rose: false,
          week3Rose: false,
          week4Rose: false,
          rosesCount: 0,
          isLotus: false,
          teacherNotes: '',
          parentFeedback: null,
          feedbackAt: null,
          feedbackBy: null,
          weeklyStats: {
            week1: getWeekStat(1, w1Health),
            week2: getWeekStat(2, w2Health),
            week3: getWeekStat(3, w3Health),
            week4: getWeekStat(4, w4Health),
          },
        };
      }

      // Month has ended but no record saved:
      // If no activity/attendance in this class, all roses are false and attendance/goals are 0
      if (!hasRealActivityData) {
        return {
          id: s.id,
          code: s.code,
          name: s.name,
          gender: s.gender,
          enrolledAt: s.enrolledAt,
          leftAt: s.leftAt,
          week1Rose: false,
          week2Rose: false,
          week3Rose: false,
          week4Rose: false,
          rosesCount: 0,
          isLotus: false,
          teacherNotes: '',
          parentFeedback: null,
          feedbackAt: null,
          feedbackBy: null,
          weeklyStats: {
            week1: getWeekStat(1, w1Health),
            week2: getWeekStat(2, w2Health),
            week3: getWeekStat(3, w3Health),
            week4: getWeekStat(4, w4Health),
          },
        };
      }

      const isWeekGoalPassed = (w) => {
        if (!isEnrolledInWeek(w)) return false;
        const tot = getWeekGoalsTotal(w);
        const ach = getWeekGoalsAchieved(w);
        if (tot === 0) return true;
        return ach >= Math.ceil(tot * 0.7);
      };
      const w1 =
        (isEnrolledInWeek(1) || weekSources.week1?.isOldClass) &&
        weekAttCounts[1] >= 4 &&
        isWeekGoalPassed(1);
      const w2 =
        (isEnrolledInWeek(2) || weekSources.week2?.isOldClass) &&
        weekAttCounts[2] >= 4 &&
        isWeekGoalPassed(2);
      const w3 =
        (isEnrolledInWeek(3) || weekSources.week3?.isOldClass) &&
        weekAttCounts[3] >= 4 &&
        isWeekGoalPassed(3);
      const w4 =
        (isEnrolledInWeek(4) || weekSources.week4?.isOldClass) &&
        weekAttCounts[4] >= 4 &&
        isWeekGoalPassed(4);
      const count = (w1 ? 1 : 0) + (w2 ? 1 : 0) + (w3 ? 1 : 0) + (w4 ? 1 : 0);

      return {
        id: s.id,
        code: s.code,
        name: s.name,
        gender: s.gender,
        enrolledAt: s.enrolledAt,
        leftAt: s.leftAt,
        weekSources,
        ...transferMeta,
        week1Rose: w1,
        week2Rose: w2,
        week3Rose: w3,
        week4Rose: w4,
        rosesCount: count,
        isLotus: count >= 4,
        teacherNotes: '',
        parentFeedback: null,
        feedbackAt: null,
        feedbackBy: null,
        weeklyStats: {
          week1: getWeekStat(1, w1Health),
          week2: getWeekStat(2, w2Health),
          week3: getWeekStat(3, w3Health),
          week4: getWeekStat(4, w4Health),
        },
      };
    });

    const lotusCount = studentList.filter((s) => s.isLotus).length;
    const completedCount = studentList.filter((s) => s.teacherNotes?.trim().length > 0).length;
    const parentFeedbackCount = studentList.filter((s) => Boolean(s.parentFeedback)).length;

    const weekRangesFormatted = activeAcademicMonth.weeksList.map((r) => {
      // 1. Check if planned activities in this week have an assigned sub-theme
      const plannedInWeek = plannedActivities.find((pa) => {
        if (!pa.scheduled_date || !pa.sub_theme) return false;
        const d = new Date(pa.scheduled_date);
        return d >= r.start && d <= r.end;
      });

      // 2. Check overlap by midpoint of the week to avoid boundary-day collisions
      const rMid = new Date((r.start.getTime() + r.end.getTime()) / 2);
      let matchedSubTheme =
        plannedInWeek?.sub_theme ||
        subThemes.find((st) => {
          const stStart = new Date(st.start_date);
          const stEnd = new Date(st.end_date);
          stEnd.setHours(23, 59, 59, 999);
          return stStart <= rMid && stEnd >= rMid;
        });

      if (!matchedSubTheme) {
        matchedSubTheme = subThemes.find((st) => {
          const stStart = new Date(st.start_date);
          const stEnd = new Date(st.end_date);
          stEnd.setHours(23, 59, 59, 999);
          return stStart < r.end && stEnd > r.start;
        });
      }

      return {
        week: r.week,
        startDateStr: r.startDateStr,
        endDateStr: r.endDateStr,
        shortLabel: r.shortLabel,
        rangeText: r.rangeText,
        themeName: matchedSubTheme?.theme?.name || null,
        subThemeName: matchedSubTheme?.name || null,
      };
    });

    const isClassPublished = dbAssessments.length > 0 && dbAssessments.some((d) => d.is_published);

    return {
      classInfo: {
        id: targetClass.public_id || targetClass.class_id.toString(),
        name: targetClass.name,
        academicYear: targetClass.school_year?.name || 'Năm học 2026–2027',
        month: numMonth,
        year: numYear,
        monthLabel: `Tháng ${numMonth}/${numYear}`,
        isEnded,
        isPublished: isClassPublished,
        publishedMonths: publishedPeriods.map((p) => `${p.year}-${p.month}`),
        totalWeeks,
        latestEvaluatedMonth: latestRecord
          ? { month: latestRecord.month, year: latestRecord.year }
          : null,
        weekRanges: weekRangesFormatted,
      },
      stats: {
        totalStudents: studentList.length,
        lotusCount,
        completedCount,
        parentFeedbackCount,
      },
      students: studentList,
    };
  }

  /**
   * Save Monthly Assessments into PostgreSQL
   */
  async saveMonthlyAssessments({
    classId,
    month = 10,
    year = 2026,
    records = [],
    evaluatedBy = 40,
  }) {
    const numMonth = Number(month) || 10;
    const numYear = Number(year) || 2026;
    const targetClass = await this.resolveClass(classId);
    const cId = targetClass.class_id;
    const evalAccountId = await this.resolveEvaluatorAccountId(evaluatedBy, classId);

    let savedCount = 0;
    if (Array.isArray(records) && records.length > 0) {
      const rawIds = records.map((r) => String(r.studentId || r.id).trim()).filter(Boolean);
      const numericIds = rawIds.filter((id) => /^\d+$/.test(id)).map((id) => BigInt(id));
      const uuidIds = rawIds.filter((id) => !/^\d+$/.test(id));

      const matchedStudents = await prisma.student.findMany({
        where: {
          OR: [
            ...(numericIds.length > 0 ? [{ student_id: { in: numericIds } }] : []),
            ...(uuidIds.length > 0 ? [{ public_id: { in: uuidIds } }] : []),
          ],
        },
        select: { student_id: true, public_id: true },
      });

      const studentIdMap = new Map();
      matchedStudents.forEach((st) => {
        studentIdMap.set(st.student_id.toString(), st.student_id);
        if (st.public_id) studentIdMap.set(st.public_id, st.student_id);
      });

      for (const rec of records) {
        const rawId = String(rec.studentId || rec.id).trim();
        const sId = studentIdMap.get(rawId) || (/^\d+$/.test(rawId) ? BigInt(rawId) : null);
        if (!sId) continue;

        const rosesCount =
          (rec.week1Rose ? 1 : 0) +
          (rec.week2Rose ? 1 : 0) +
          (rec.week3Rose ? 1 : 0) +
          (rec.week4Rose ? 1 : 0);

        await prisma.monthlyAssessment.upsert({
          where: {
            student_id_month_year: {
              student_id: sId,
              month: numMonth,
              year: numYear,
            },
          },
          update: {
            class_id: cId,
            week_1_rose: Boolean(rec.week1Rose),
            week_2_rose: Boolean(rec.week2Rose),
            week_3_rose: Boolean(rec.week3Rose),
            week_4_rose: Boolean(rec.week4Rose),
            week_5_rose: Boolean(rec.week5Rose),
            roses_count: rosesCount,
            teacher_notes: rec.teacherNotes || '',
            evaluated_by: evalAccountId,
            updated_at: new Date(),
          },
          create: {
            student_id: sId,
            class_id: cId,
            month: numMonth,
            year: numYear,
            week_1_rose: Boolean(rec.week1Rose),
            week_2_rose: Boolean(rec.week2Rose),
            week_3_rose: Boolean(rec.week3Rose),
            week_4_rose: Boolean(rec.week4Rose),
            week_5_rose: Boolean(rec.week5Rose),
            roses_count: rosesCount,
            teacher_notes: rec.teacherNotes || '',
            evaluated_by: evalAccountId,
          },
        });
        savedCount++;
      }

      // Notification 17: Add Teacher Monthly Comment / công bố sổ tháng (Nhận xét tháng của trẻ đã sẵn sàng cho PH -> PH của trẻ)
      (async () => {
        try {
          for (const rec of records) {
            const rawId = String(rec.studentId || rec.id).trim();
            const sId = studentIdMap.get(rawId) || (/^\d+$/.test(rawId) ? BigInt(rawId) : null);
            if (!sId) continue;
            const targetStudent = matchedStudents.find((s) => s.student_id === sId);
            if (targetStudent?.account_id && (rec.teacherNotes || rec.week1Rose !== undefined)) {
              await notificationService.emitSystemNotification({
                recipientAccountIds: [targetStudent.account_id],
                creatorAccountId: evalAccountId,
                type: 'MONTHLY_ROSE_REPORT',
                title: `Sổ bé ngoan tháng ${numMonth}/${numYear}`,
                body: `Nhận xét và kết quả rèn luyện tháng ${numMonth}/${numYear} của bé ${targetStudent.full_name} đã sẵn sàng trên ứng dụng.`,
                data: {
                  type: 'MONTHLY_COMMENT_PUBLISHED',
                  studentId: sId.toString(),
                  month: numMonth,
                  year: numYear,
                },
              });
            }
          }
        } catch (e) {
          logger.warn(
            { err: e.message },
            'Failed to emit notification for monthly assessment saving',
          );
        }
      })();
    }

    return {
      success: true,
      message: 'Lưu sổ bé ngoan tháng thành công',
      savedCount,
    };
  }

  /**
   * Get Semester Assessments querying live PostgreSQL
   */
  async getSemesterAssessments({ classId, semester = 'SEMESTER_1', year = 2026 }) {
    const sem = semester === 'SEMESTER_2' ? 'SEMESTER_2' : 'SEMESTER_1';
    const targetClass = await this.resolveClass(classId);
    const students = await this.getEnrolledStudents(targetClass.class_id);

    const schoolYear = targetClass.school_year;
    const s1Start = schoolYear?.start_date
      ? new Date(schoolYear.start_date)
      : new Date('2026-09-07');
    const s1End = schoolYear?.semester_1_end_date
      ? new Date(schoolYear.semester_1_end_date)
      : new Date('2027-01-15');
    const s2End = schoolYear?.end_date ? new Date(schoolYear.end_date) : new Date('2027-05-31');
    const s2Start = new Date(s1End);
    s2Start.setDate(s2Start.getDate() + 1);

    const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const formatVN = (d) => `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()}`;
    const formatISO = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

    const isSem2 = sem === 'SEMESTER_2';
    const semStart = isSem2 ? s2Start : s1Start;
    const semEnd = isSem2 ? s2End : s1End;

    // Check if semester has started
    const isStarted = now >= semStart;
    const isCompleted = now > semEnd;
    const isOngoing = isStarted && !isCompleted;

    const semesterDates = {
      semester: sem,
      semesterLabel: isSem2 ? 'Học kỳ 2' : 'Học kỳ 1',
      startDate: formatISO(semStart),
      endDate: formatISO(semEnd),
      startDateVN: formatVN(semStart),
      endDateVN: formatVN(semEnd),
      dateRangeLabel: `${formatVN(semStart)} – ${formatVN(semEnd)}`,
      status: !isStarted ? 'NOT_STARTED' : isCompleted ? 'COMPLETED' : 'ONGOING',
      statusLabel: !isStarted ? 'Chưa bắt đầu' : isCompleted ? 'Đã kết thúc' : 'Đang diễn ra',
    };

    // Calculate effective date range for metrics
    let calculatedFrom = null;
    let calculatedUntil = null;
    let calculatedFromVN = null;
    let calculatedUntilVN = null;
    let calculationPeriodLabel = '';
    let totalSchoolDays = 0;

    if (isStarted) {
      calculatedFrom = formatISO(semStart);
      calculatedFromVN = formatVN(semStart);
      const effectiveEnd = now < semEnd ? now : semEnd;
      calculatedUntil = formatISO(effectiveEnd);
      calculatedUntilVN = formatVN(effectiveEnd);
      calculationPeriodLabel = `Từ ${calculatedFromVN} đến ${calculatedUntilVN}`;

      // Count actual weekdays (Monday - Friday) between semStart and effectiveEnd
      let count = 0;
      const cur = new Date(semStart);
      cur.setHours(0, 0, 0, 0);
      const endLimit = new Date(effectiveEnd);
      endLimit.setHours(23, 59, 59, 999);
      while (cur <= endLimit) {
        const d = cur.getDay();
        if (d !== 0 && d !== 6) {
          count++;
        }
        cur.setDate(cur.getDate() + 1);
      }
      totalSchoolDays = count;
    }

    const studentDbIds = students.map((s) => s._student_id);
    const effectiveEnd = now < semEnd ? now : semEnd;

    let healthRecords = [];
    let attendanceGroups = [];
    let dailyAssessmentRecords = [];
    let semesterSubThemeActivities = [];
    let dbAssessments = [];
    let allStudentEnrollments = [];
    let allSemesterAssessments = [];
    let transferredPlannedActivities = [];

    if (isStarted) {
      [
        healthRecords,
        attendanceGroups,
        dailyAssessmentRecords,
        semesterSubThemeActivities,
        dbAssessments,
        allStudentEnrollments,
        allSemesterAssessments,
      ] = await Promise.all([
        // Latest health assessment per student
        prisma.healthAssessment.findMany({
          where: {
            student_id: { in: studentDbIds },
            deleted_at: null,
          },
          distinct: ['student_id'],
          orderBy: { assessment_date: 'desc' },
          select: {
            student_id: true,
            assessment_date: true,
            height: true,
            weight: true,
            height_for_age_zscore: true,
            weight_for_age_zscore: true,
            bmi_for_age_zscore: true,
            bmi: true,
            recorder: {
              select: {
                username: true,
                teacher: { select: { full_name: true } },
              },
            },
          },
        }),
        // Group attendance across ALL classes the student attended during [semStart, effectiveEnd]
        prisma.attendance.groupBy({
          by: ['student_id', 'class_id', 'status'],
          where: {
            student_id: { in: studentDbIds },
            date: {
              gte: semStart,
              lte: effectiveEnd,
            },
            deleted_at: null,
          },
          _count: { _all: true },
        }),
        // Lean daily assessments for ongoing/completed semester (include date & evaluator)
        prisma.dailyAssessment.findMany({
          where: {
            student_id: { in: studentDbIds },
            assessment_date: {
              gte: semStart,
              lte: effectiveEnd,
            },
          },
          select: {
            student_id: true,
            assessment_date: true,
            status: true,
            goal_id: true,
            evaluator: {
              select: {
                username: true,
                teacher: { select: { full_name: true } },
              },
            },
            goal: {
              select: { goal_id: true, domain: true, title: true, goal_code: true },
            },
            activity: {
              select: {
                content: {
                  select: {
                    goal: {
                      select: { goal_id: true, domain: true, title: true, goal_code: true },
                    },
                  },
                },
              },
            },
          },
        }),
        // Lean planned activities to collect distinct planned goals per domain
        prisma.subThemeActivity.findMany({
          where: {
            class_id: targetClass.class_id,
            scheduled_date: {
              gte: semStart,
              lte: effectiveEnd,
            },
          },
          select: {
            activity: {
              select: {
                content: {
                  select: {
                    goal: {
                      select: { goal_id: true, domain: true, title: true, goal_code: true },
                    },
                  },
                },
              },
            },
          },
        }),
        prisma.semesterAssessment.findMany({
          where: {
            class_id: targetClass.class_id,
            semester: sem,
          },
          select: {
            student_id: true,
            teacher_notes: true,
            updated_at: true,
            is_published: true,
          },
        }),
        prisma.studentEnrollment.findMany({
          where: {
            student_id: { in: studentDbIds },
            class: {
              school_year_id: targetClass.school_year_id || undefined,
            },
          },
          include: {
            class: { select: { class_id: true, name: true } },
          },
          orderBy: { enrolled_at: 'asc' },
        }),
        prisma.semesterAssessment.findMany({
          where: {
            student_id: { in: studentDbIds },
            semester: sem,
          },
          include: {
            class: { select: { class_id: true, name: true } },
            evaluator: {
              select: {
                username: true,
                teacher: { select: { full_name: true } },
              },
            },
          },
        }),
      ]);

      const extraClassIds = Array.from(
        new Set(
          allStudentEnrollments
            .filter((e) => e.class_id !== targetClass.class_id)
            .map((e) => e.class_id),
        ),
      );
      if (extraClassIds.length > 0) {
        transferredPlannedActivities = await prisma.subThemeActivity.findMany({
          where: {
            class_id: { in: [...extraClassIds, targetClass.class_id] },
            scheduled_date: {
              gte: semStart,
              lte: effectiveEnd,
            },
          },
          select: {
            class_id: true,
            scheduled_date: true,
            activity: {
              select: {
                content: {
                  select: {
                    goal: {
                      select: { goal_id: true, domain: true, title: true, goal_code: true },
                    },
                  },
                },
              },
            },
          },
        });
      }
    } else {
      dbAssessments = await prisma.semesterAssessment.findMany({
        where: {
          class_id: targetClass.class_id,
          semester: sem,
        },
        select: {
          student_id: true,
          teacher_notes: true,
          updated_at: true,
          is_published: true,
        },
      });
    }

    const semEnrollMap = new Map();
    allStudentEnrollments.forEach((se) => {
      const k = se.student_id.toString();
      if (!semEnrollMap.has(k)) semEnrollMap.set(k, []);
      semEnrollMap.get(k).push(se);
    });

    const allSemAssMap = new Map();
    allSemesterAssessments.forEach((sa) => {
      const k = sa.student_id.toString();
      if (!allSemAssMap.has(k)) allSemAssMap.set(k, []);
      allSemAssMap.get(k).push(sa);
    });

    const classNamesById = new Map();
    classNamesById.set(targetClass.class_id.toString(), targetClass.name);
    allStudentEnrollments.forEach((se) => {
      if (se.class) {
        classNamesById.set(se.class.class_id.toString(), se.class.name);
      }
    });

    const healthMap = new Map();
    healthRecords.forEach((h) => {
      const sid = h.student_id.toString();
      if (!healthMap.has(sid)) {
        healthMap.set(sid, h);
      }
    });

    const attendanceStatsMap = new Map();
    const attendanceByClassMap = new Map();
    attendanceGroups.forEach((grp) => {
      const sid = grp.student_id.toString();
      const cid = grp.class_id.toString();
      if (!attendanceStatsMap.has(sid)) {
        attendanceStatsMap.set(sid, { present: 0, absent: 0 });
      }
      if (!attendanceByClassMap.has(sid)) {
        attendanceByClassMap.set(sid, new Map());
      }
      const classMap = attendanceByClassMap.get(sid);
      if (!classMap.has(cid)) {
        classMap.set(cid, {
          className: classNamesById.get(cid) || 'Lớp khác',
          isOldClass: cid !== targetClass.class_id.toString(),
          present: 0,
          absent: 0,
        });
      }
      const st = attendanceStatsMap.get(sid);
      const cst = classMap.get(cid);
      const cnt = grp._count?._all || 0;
      if (grp.status === 'PRESENT' || grp.status === 'LATE') {
        st.present += cnt;
        cst.present += cnt;
      } else {
        st.absent += cnt;
        cst.absent += cnt;
      }
    });

    const studentDailyAssessmentsMap = new Map();
    dailyAssessmentRecords.forEach((da) => {
      const sid = da.student_id.toString();
      if (!studentDailyAssessmentsMap.has(sid)) {
        studentDailyAssessmentsMap.set(sid, []);
      }
      studentDailyAssessmentsMap.get(sid).push(da);
    });

    const semesterClassGoals = new Map();
    const domainTargetGoals = {
      PHYSICAL: new Set(),
      COGNITIVE: new Set(),
      LANGUAGE: new Set(),
      SOCIO_EMOTIONAL: new Set(),
      AESTHETIC: new Set(),
    };

    semesterSubThemeActivities.forEach((sa) => {
      const goal = sa.activity?.content?.goal;
      if (goal) {
        const gid = goal.goal_id ? goal.goal_id.toString() : null;
        const dom = goal.domain || 'PHYSICAL';
        if (gid && domainTargetGoals[dom]) {
          domainTargetGoals[dom].add(gid);
          semesterClassGoals.set(gid, {
            goalId: gid,
            domain: dom,
            title: goal.title || goal.goal_code,
          });
        }
      }
    });

    dailyAssessmentRecords.forEach((da) => {
      const goal = da.goal || da.activity?.content?.goal;
      if (goal) {
        const gid = goal.goal_id ? goal.goal_id.toString() : da.goal_id?.toString();
        const dom = goal.domain || 'PHYSICAL';
        if (gid && domainTargetGoals[dom]) {
          domainTargetGoals[dom].add(gid);
          semesterClassGoals.set(gid, {
            goalId: gid,
            domain: dom,
            title: goal.title || goal.goal_code,
          });
        }
      }
    });

    const map = new Map();
    dbAssessments.forEach((item) => {
      map.set(item.student_id.toString(), item);
    });

    const studentList = students.map((s, idx) => {
      const existing = map.get(s._student_id.toString());

      if (!isStarted) {
        // Semester 2 hasn't started yet! No fake evaluation numbers
        return {
          id: s.id,
          code: s.code,
          name: s.name,
          gender: s.gender,
          semester: sem,
          attendance: {
            presentDays: 0,
            totalDays: 0,
            rate: null,
          },
          hasEvaluatedGoals: false,
          domains: {
            physical: null,
            cognitive: null,
            language: null,
            socioEmotional: null,
            aesthetic: null,
          },
          domainBreakdown: null,
          totalGoals: null,
          overallGoalsRate: null,
          health: {
            status: '--',
            heightStatus: '--',
            weightStatus: '--',
            height: null,
            weight: null,
            examLabel: '--',
            examDate: '--',
          },
          teacherNotes: existing?.teacher_notes || '',
          isEvaluated: Boolean(existing?.teacher_notes?.trim()),
          updatedAt: existing?.updated_at ? existing.updated_at.toISOString() : null,
        };
      }

      // Real health assessment resolution from PostgreSQL using WHO Z-Scores
      const healthRec = healthMap.get(s._student_id.toString());
      let healthStatus = 'Bình thường';
      let heightStatus = 'Đạt chuẩn';
      let weightStatus = 'Đạt chuẩn';
      let examDateFormatted = '--';
      let examLabel = '--';
      if (healthRec) {
        if (healthRec.assessment_date) {
          const hd = new Date(healthRec.assessment_date);
          examDateFormatted = formatVN(hd);
          const examMonth = (hd.getMonth() + 1).toString().padStart(2, '0');
          const examYear = hd.getFullYear();
          examLabel = `${examMonth}/${examYear}`;
        }
        const evalResult = getClassificationFromZScores({
          heightZ: healthRec.height_for_age_zscore,
          weightZ: healthRec.weight_for_age_zscore,
          bmiZ: healthRec.bmi_for_age_zscore,
          bmiVal: healthRec.bmi,
        });
        healthStatus = evalResult.label;

        const hz =
          healthRec.height_for_age_zscore != null ? Number(healthRec.height_for_age_zscore) : null;
        if (hz != null && !isNaN(hz)) {
          if (hz < -3) heightStatus = 'Thấp còi độ 2 (nặng)';
          else if (hz < -2) heightStatus = 'Thấp còi độ 1';
          else if (hz > 2) heightStatus = 'Cao hơn tuổi';
        }

        const bz =
          healthRec.bmi_for_age_zscore != null ? Number(healthRec.bmi_for_age_zscore) : null;
        const wz =
          healthRec.weight_for_age_zscore != null ? Number(healthRec.weight_for_age_zscore) : null;
        if (bz != null && !isNaN(bz)) {
          if (bz > 3) weightStatus = 'Béo phì';
          else if (bz > 2) weightStatus = 'Thừa cân';
          else if (bz > 1.5 && (wz == null || wz > 1.5)) weightStatus = 'Nguy cơ thừa cân';
          else if (bz < -3) weightStatus = 'Gầy còm nặng';
          else if (bz < -2) weightStatus = 'Gầy còm';
        }
        if (weightStatus === 'Đạt chuẩn' && wz != null && !isNaN(wz)) {
          if (wz < -3) weightStatus = 'Suy dinh dưỡng nặng';
          else if (wz < -2) weightStatus = 'Suy dinh dưỡng nhẹ cân';
          else if (wz > 2) weightStatus = 'Cân nặng cao hơn tuổi';
        }
      } else {
        healthStatus = 'Chưa đánh giá';
        heightStatus = 'Chưa đánh giá';
        weightStatus = 'Chưa đánh giá';
        examDateFormatted = '--';
        examLabel = '--';
      }

      // Real attendance resolution from PostgreSQL
      const attStat = attendanceStatsMap.get(s._student_id.toString());
      let presentDays = 0;
      let totalAttDays = 0;
      let attendanceRate = null;
      if (attStat && attStat.present + attStat.absent > 0) {
        presentDays = attStat.present;
        totalAttDays = attStat.present + attStat.absent;
        attendanceRate = totalAttDays > 0 ? Math.round((presentDays / totalAttDays) * 100) : null;
      } else {
        presentDays = 0;
        totalAttDays = 0;
        attendanceRate = null;
      }

      // 5 Developmental domains calculations based on DISTINCT Educational Goals
      const sIdStr = s._student_id.toString();
      const sEnrs = semEnrollMap.get(sIdStr) || [];
      const currentTargetEnr = sEnrs.find((se) => se.class_id === targetClass.class_id);
      const isTransferredStudent = sEnrs.length > 1;
      const oldEnr = sEnrs.find((se) => se.class_id !== targetClass.class_id);

      // TH2: Transferred AFTER Semester 1 ended (viewing SEMESTER_1 in new class)
      const isTransferredAfterS1 =
        sem === 'SEMESTER_1' &&
        isTransferredStudent &&
        currentTargetEnr?.enrolled_at &&
        new Date(currentTargetEnr.enrolled_at) > s1End;

      const oldSemAssList = (allSemAssMap.get(sIdStr) || []).filter(
        (sa) => sa.class_id !== targetClass.class_id,
      );
      const frozenOldSemAss = isTransferredAfterS1 ? oldSemAssList[oldSemAssList.length - 1] : null;
      const isFrozenFromOldClass = Boolean(isTransferredAfterS1 && frozenOldSemAss);

      const studentDAs = studentDailyAssessmentsMap.get(sIdStr) || [];
      const evaluatedDAs = studentDAs.filter(
        (da) =>
          da.status === 'ACHIEVED' || da.status === 'NOT_ACHIEVED' || da.status === 'OUTSTANDING',
      );

      // Resolve which class each DA occurred in (via enrollment date ranges)
      const resolveDAClassInfo = (daDate) => {
        if (!daDate || sEnrs.length === 0) {
          return { className: targetClass.name, isOldClass: false };
        }
        const d = new Date(daDate);
        const matched = sEnrs.find((se) => {
          const eD = se.enrolled_at ? new Date(se.enrolled_at) : null;
          const lD = se.left_at ? new Date(se.left_at) : null;
          return (!eD || d >= eD) && (!lD || d < lD);
        });
        if (matched?.class) {
          return {
            className: matched.class.name,
            isOldClass: matched.class.class_id !== targetClass.class_id,
          };
        }
        return { className: targetClass.name, isOldClass: false };
      };

      // Personal target goals for transferred students:
      // Union of planned goals in each class during the student's actual enrollment window in that class (?/80+)
      let effectiveDomainTargetGoals = domainTargetGoals;
      if (isTransferredStudent && transferredPlannedActivities.length > 0) {
        const personalTargets = {
          PHYSICAL: new Set(),
          COGNITIVE: new Set(),
          LANGUAGE: new Set(),
          SOCIO_EMOTIONAL: new Set(),
          AESTHETIC: new Set(),
        };
        transferredPlannedActivities.forEach((pa) => {
          const g = pa.activity?.content?.goal;
          if (!g || !pa.scheduled_date) return;
          const sched = new Date(pa.scheduled_date);
          const wasEnrolledThen = sEnrs.some((se) => {
            if (se.class_id !== pa.class_id) return false;
            const eD = se.enrolled_at ? new Date(se.enrolled_at) : null;
            const lD = se.left_at ? new Date(se.left_at) : null;
            return (!eD || sched >= eD) && (!lD || sched < lD);
          });
          if (wasEnrolledThen) {
            const gid = g.goal_id ? g.goal_id.toString() : null;
            const dom = g.domain || 'PHYSICAL';
            if (gid && personalTargets[dom]) personalTargets[dom].add(gid);
          }
        });
        evaluatedDAs.forEach((da) => {
          const g = da.goal || da.activity?.content?.goal;
          if (!g) return;
          const gid = g.goal_id ? g.goal_id.toString() : da.goal_id?.toString();
          const dom = g.domain || 'PHYSICAL';
          if (gid && personalTargets[dom]) personalTargets[dom].add(gid);
        });
        effectiveDomainTargetGoals = personalTargets;
      }

      const hasEvaluatedGoals = evaluatedDAs.length > 0;
      let domainGoals = null;
      let domains = {
        physical: null,
        cognitive: null,
        language: null,
        socioEmotional: null,
        aesthetic: null,
      };
      let overallGoalsRate = null;
      let totalAchievedGoals = 0;
      let totalEvaluatedGoals = 0;
      let needsSupport = false;
      let hasNotAchieved = false;
      let isOutstanding = false;
      const goalHistory = [];

      if (hasEvaluatedGoals) {
        // Group evaluated DAs by DISTINCT goal, keeping full per-attempt history with class attribution
        const studentGoalMap = new Map();
        evaluatedDAs.forEach((da) => {
          const goal = da.goal || da.activity?.content?.goal;
          if (!goal) return;
          const gid = goal.goal_id ? goal.goal_id.toString() : da.goal_id?.toString();
          if (!gid) return;
          const dom = goal.domain || 'PHYSICAL';
          const isAchievedAttempt = da.status === 'ACHIEVED' || da.status === 'OUTSTANDING';
          const classInfo = resolveDAClassInfo(da.assessment_date);
          const evaluatorName = da.evaluator?.teacher?.full_name || da.evaluator?.username || null;

          if (!studentGoalMap.has(gid)) {
            studentGoalMap.set(gid, {
              goalId: gid,
              goalCode: goal.goal_code,
              title: goal.title,
              domain: dom,
              achieved: false,
              notAchieved: false,
              outstanding: false,
              consecutiveNotAchieved: false,
              attempts: [],
            });
          }
          studentGoalMap.get(gid).attempts.push({
            date: da.assessment_date
              ? new Date(da.assessment_date).toISOString().slice(0, 10)
              : null,
            status: da.status,
            achieved: isAchievedAttempt,
            className: classInfo.className,
            isOldClass: classInfo.isOldClass,
            evaluatorName,
          });
        });

        let hasConsecutiveNotAchieved = false;
        studentGoalMap.forEach((val) => {
          const sortedAttempts = [...val.attempts].sort((a, b) =>
            (a.date || '').localeCompare(b.date || ''),
          );
          const totalAttempts = sortedAttempts.length;
          const notAchievedCount = sortedAttempts.filter((a) => a.status === 'NOT_ACHIEVED').length;
          const outstandingCount = sortedAttempts.filter((a) => a.status === 'OUTSTANDING').length;

          // > 40% lượt NOT_ACHIEVED => mục tiêu Chưa Đạt (ngưỡng > 40%, không phải >= 40%)
          const isGoalNotAchieved = totalAttempts > 0 && notAchievedCount / totalAttempts > 0.4;
          // >= 40% lượt OUTSTANDING (và không bị xếp Chưa Đạt) => mục tiêu Vượt trội
          const isGoalOutstanding =
            !isGoalNotAchieved && totalAttempts > 0 && outstandingCount / totalAttempts >= 0.4;
          // Liên tục chưa đạt ở 2 lượt đánh giá gần nhất
          const isConsecutive =
            totalAttempts >= 2 &&
            sortedAttempts[totalAttempts - 1].status === 'NOT_ACHIEVED' &&
            sortedAttempts[totalAttempts - 2].status === 'NOT_ACHIEVED';

          val.notAchieved = isGoalNotAchieved;
          val.achieved = totalAttempts > 0 && !isGoalNotAchieved;
          val.outstanding = isGoalOutstanding;
          val.consecutiveNotAchieved = isConsecutive;
          if (isConsecutive) hasConsecutiveNotAchieved = true;
          goalHistory.push(val);
        });

        const domainCounts = {
          PHYSICAL: {
            passed: 0,
            notAchieved: 0,
            outstanding: 0,
            evaluated: 0,
            total: effectiveDomainTargetGoals.PHYSICAL.size,
          },
          COGNITIVE: {
            passed: 0,
            notAchieved: 0,
            outstanding: 0,
            evaluated: 0,
            total: effectiveDomainTargetGoals.COGNITIVE.size,
          },
          LANGUAGE: {
            passed: 0,
            notAchieved: 0,
            outstanding: 0,
            evaluated: 0,
            total: effectiveDomainTargetGoals.LANGUAGE.size,
          },
          SOCIO_EMOTIONAL: {
            passed: 0,
            notAchieved: 0,
            outstanding: 0,
            evaluated: 0,
            total: effectiveDomainTargetGoals.SOCIO_EMOTIONAL.size,
          },
          AESTHETIC: {
            passed: 0,
            notAchieved: 0,
            outstanding: 0,
            evaluated: 0,
            total: effectiveDomainTargetGoals.AESTHETIC.size,
          },
        };

        studentGoalMap.forEach(({ domain, achieved, notAchieved, outstanding }) => {
          if (domainCounts[domain]) {
            domainCounts[domain].evaluated++;
            if (achieved) domainCounts[domain].passed++;
            if (notAchieved) domainCounts[domain].notAchieved++;
            if (outstanding) domainCounts[domain].outstanding++;
          }
        });

        const calcDomain = (domKey) => {
          const dc = domainCounts[domKey];
          if (!dc) return null;
          const targetTotal = dc.total > 0 ? dc.total : dc.evaluated;
          if (targetTotal === 0 && dc.evaluated === 0) return null;
          const effectiveTotal = targetTotal > 0 ? targetTotal : dc.evaluated;
          const rate = Math.round((dc.passed / effectiveTotal) * 100);
          return {
            rate,
            achieved: dc.passed,
            evaluated: dc.evaluated,
            notAchieved: dc.notAchieved,
            outstanding: dc.outstanding,
            total: effectiveTotal,
            targetTotal: effectiveTotal,
          };
        };

        const domainStatsList = Object.values(domainCounts);
        const evaluatedGoalsSum = domainStatsList.reduce((sum, dc) => sum + dc.evaluated, 0);
        const notAchievedGoalsSum = domainStatsList.reduce((sum, dc) => sum + dc.notAchieved, 0);
        const supportThresholdDomains = domainStatsList.filter(
          (dc) => dc.evaluated > 0 && dc.notAchieved / dc.evaluated >= 0.2,
        );
        const domainsWithNotAchieved = domainStatsList.filter((dc) => dc.notAchieved > 0);
        const outstandingThresholdDomains = domainStatsList.filter(
          (dc) => dc.evaluated > 0 && dc.outstanding / dc.evaluated >= 0.3,
        );
        const domainsWithOutstanding = domainStatsList.filter((dc) => dc.outstanding > 0);

        hasNotAchieved = notAchievedGoalsSum > 0;
        needsSupport =
          evaluatedGoalsSum > 0 &&
          (notAchievedGoalsSum / evaluatedGoalsSum >= 0.2 ||
            supportThresholdDomains.length >= 1 ||
            domainsWithNotAchieved.length >= 2 ||
            hasConsecutiveNotAchieved);
        const needsFullSupport = needsSupport && domainsWithNotAchieved.length >= 2;
        isOutstanding =
          !needsSupport &&
          evaluatedGoalsSum > 0 &&
          notAchievedGoalsSum === 0 &&
          (outstandingThresholdDomains.length >= 1 || domainsWithOutstanding.length >= 2);
        const isComprehensiveOutstanding = isOutstanding && domainsWithOutstanding.length >= 2;

        const phys = calcDomain('PHYSICAL');
        const cogn = calcDomain('COGNITIVE');
        const lang = calcDomain('LANGUAGE');
        const soci = calcDomain('SOCIO_EMOTIONAL');
        const aest = calcDomain('AESTHETIC');

        domains = {
          physical: phys?.rate ?? null,
          cognitive: cogn?.rate ?? null,
          language: lang?.rate ?? null,
          socioEmotional: soci?.rate ?? null,
          aesthetic: aest?.rate ?? null,
        };

        domainGoals = {
          physical: phys,
          cognitive: cogn,
          language: lang,
          socioEmotional: soci,
          aesthetic: aest,
        };

        const ratedList = [
          domains.physical,
          domains.cognitive,
          domains.language,
          domains.socioEmotional,
          domains.aesthetic,
        ].filter((v) => v !== null);
        overallGoalsRate =
          ratedList.length > 0
            ? Math.round(ratedList.reduce((a, b) => a + b, 0) / ratedList.length)
            : null;
        totalAchievedGoals =
          (phys?.achieved || 0) +
          (cogn?.achieved || 0) +
          (lang?.achieved || 0) +
          (soci?.achieved || 0) +
          (aest?.achieved || 0);
        totalEvaluatedGoals =
          (phys?.total || 0) +
          (cogn?.total || 0) +
          (lang?.total || 0) +
          (soci?.total || 0) +
          (aest?.total || 0);
      }

      const savedNote = isFrozenFromOldClass
        ? frozenOldSemAss.teacher_notes
        : existing?.teacher_notes;
      const hasSavedNote = typeof savedNote === 'string' && savedNote.trim().length > 0;
      const attClassBreakdown = Array.from(
        (attendanceByClassMap.get(sIdStr) || new Map()).values(),
      ).map((c) => ({
        className: c.className,
        isOldClass: c.isOldClass,
        present: c.present,
        total: c.present + c.absent,
      }));

      let transferGoalSummary = null;
      if (isTransferredStudent) {
        const classTotalGoals =
          domainTargetGoals.PHYSICAL.size +
          domainTargetGoals.COGNITIVE.size +
          domainTargetGoals.LANGUAGE.size +
          domainTargetGoals.SOCIO_EMOTIONAL.size +
          domainTargetGoals.AESTHETIC.size;
        const studentTotalGoals =
          effectiveDomainTargetGoals.PHYSICAL.size +
          effectiveDomainTargetGoals.COGNITIVE.size +
          effectiveDomainTargetGoals.LANGUAGE.size +
          effectiveDomainTargetGoals.SOCIO_EMOTIONAL.size +
          effectiveDomainTargetGoals.AESTHETIC.size;

        const allClassGoalIds = new Set([
          ...domainTargetGoals.PHYSICAL,
          ...domainTargetGoals.COGNITIVE,
          ...domainTargetGoals.LANGUAGE,
          ...domainTargetGoals.SOCIO_EMOTIONAL,
          ...domainTargetGoals.AESTHETIC,
        ]);
        const allStudentGoalIds = new Set([
          ...effectiveDomainTargetGoals.PHYSICAL,
          ...effectiveDomainTargetGoals.COGNITIVE,
          ...effectiveDomainTargetGoals.LANGUAGE,
          ...effectiveDomainTargetGoals.SOCIO_EMOTIONAL,
          ...effectiveDomainTargetGoals.AESTHETIC,
        ]);
        let missedGoalsCount = 0;
        allClassGoalIds.forEach((gid) => {
          if (!allStudentGoalIds.has(gid)) missedGoalsCount++;
        });

        transferGoalSummary = {
          classTotalGoals,
          studentTotalGoals,
          missedGoalsCount,
          perDomain: {
            physical: {
              label: 'Thể chất',
              studentTotal: effectiveDomainTargetGoals.PHYSICAL.size,
              classTotal: domainTargetGoals.PHYSICAL.size,
              diff: Math.max(
                0,
                domainTargetGoals.PHYSICAL.size - effectiveDomainTargetGoals.PHYSICAL.size,
              ),
            },
            cognitive: {
              label: 'Nhận thức',
              studentTotal: effectiveDomainTargetGoals.COGNITIVE.size,
              classTotal: domainTargetGoals.COGNITIVE.size,
              diff: Math.max(
                0,
                domainTargetGoals.COGNITIVE.size - effectiveDomainTargetGoals.COGNITIVE.size,
              ),
            },
            language: {
              label: 'Ngôn ngữ',
              studentTotal: effectiveDomainTargetGoals.LANGUAGE.size,
              classTotal: domainTargetGoals.LANGUAGE.size,
              diff: Math.max(
                0,
                domainTargetGoals.LANGUAGE.size - effectiveDomainTargetGoals.LANGUAGE.size,
              ),
            },
            socioEmotional: {
              label: 'TC - KNXH',
              studentTotal: effectiveDomainTargetGoals.SOCIO_EMOTIONAL.size,
              classTotal: domainTargetGoals.SOCIO_EMOTIONAL.size,
              diff: Math.max(
                0,
                domainTargetGoals.SOCIO_EMOTIONAL.size -
                  effectiveDomainTargetGoals.SOCIO_EMOTIONAL.size,
              ),
            },
            aesthetic: {
              label: 'Thẩm mỹ',
              studentTotal: effectiveDomainTargetGoals.AESTHETIC.size,
              classTotal: domainTargetGoals.AESTHETIC.size,
              diff: Math.max(
                0,
                domainTargetGoals.AESTHETIC.size - effectiveDomainTargetGoals.AESTHETIC.size,
              ),
            },
          },
        };
      }

      return {
        id: s.id,
        code: s.code,
        name: s.name,
        gender: s.gender,
        semester: sem,
        isTransferredStudent,
        isFrozenFromOldClass,
        sourceClassName: frozenOldSemAss?.class?.name || oldEnr?.class?.name || null,
        transferDate: currentTargetEnr?.enrolled_at
          ? new Date(currentTargetEnr.enrolled_at).toISOString().slice(0, 10)
          : null,
        transferGoalSummary,
        goalHistory,
        attendance: {
          presentDays,
          totalDays: attendanceRate !== null ? totalAttDays || totalSchoolDays : 0,
          rate: attendanceRate,
          breakdown: attClassBreakdown,
        },
        hasEvaluatedGoals,
        needsSupport,
        needsFullSupport: false,
        hasNotAchieved,
        isOutstanding,
        isComprehensiveOutstanding: false,
        domains: {
          physical: domains.physical,
          cognitive: domains.cognitive,
          language: domains.language,
          socioEmotional: domains.socioEmotional,
          aesthetic: domains.aesthetic,
        },
        domainBreakdown: domainGoals,
        totalGoals: hasEvaluatedGoals
          ? {
              achieved: totalAchievedGoals,
              total: totalEvaluatedGoals,
              rate:
                totalEvaluatedGoals > 0
                  ? Math.round((totalAchievedGoals / totalEvaluatedGoals) * 100)
                  : 0,
            }
          : null,
        overallGoalsRate,
        health: {
          status: healthStatus,
          heightStatus,
          weightStatus,
          height: healthRec?.height ? Number(healthRec.height) : null,
          weight: healthRec?.weight ? Number(healthRec.weight) : null,
          heightZ: healthRec?.height_for_age_zscore
            ? Number(healthRec.height_for_age_zscore)
            : null,
          weightZ: healthRec?.weight_for_age_zscore
            ? Number(healthRec.weight_for_age_zscore)
            : null,
          bmiZ: healthRec?.bmi_for_age_zscore ? Number(healthRec.bmi_for_age_zscore) : null,
          examLabel,
          examDate: examDateFormatted,
        },
        teacherNotes: hasSavedNote ? savedNote : '',
        isEvaluated: hasSavedNote,
        isPublished: isFrozenFromOldClass
          ? Boolean(frozenOldSemAss.is_published)
          : Boolean(existing?.is_published),
        updatedAt: (isFrozenFromOldClass ? frozenOldSemAss?.updated_at : existing?.updated_at)
          ? (isFrozenFromOldClass ? frozenOldSemAss.updated_at : existing.updated_at).toISOString()
          : null,
      };
    });

    const completedCount = studentList.filter((s) => s.isEvaluated).length;
    const pendingCount = studentList.length - completedCount;
    const isClassPublished = dbAssessments.length > 0 && dbAssessments.some((d) => d.is_published);

    return {
      classInfo: {
        id: targetClass.public_id || targetClass.class_id.toString(),
        name: targetClass.name,
        academicYear: schoolYear?.name || 'Năm học 2026–2027',
        semester: sem,
        semesterLabel: isSem2 ? 'Học kỳ 2' : 'Học kỳ 1',
        semesterDates,
        calculatedFrom,
        calculatedUntil,
        calculatedFromVN,
        calculatedUntilVN,
        calculationPeriodLabel,
        totalSchoolDays,
        isStarted,
        isOngoing,
        isCompleted,
        isPublished: isClassPublished,
      },
      stats: {
        totalStudents: studentList.length,
        completedCount,
        pendingCount,
      },
      students: studentList,
    };
  }

  /**
   * Save Semester Assessments
   */
  async saveSemesterAssessments({
    classId,
    semester = 'SEMESTER_1',
    records = [],
    evaluatedBy = 40,
  }) {
    const sem = semester === 'SEMESTER_2' ? 'SEMESTER_2' : 'SEMESTER_1';
    const targetClass = await this.resolveClass(classId);
    const cId = targetClass.class_id;
    const evalAccountId = await this.resolveEvaluatorAccountId(evaluatedBy, classId);

    let savedCount = 0;
    if (Array.isArray(records) && records.length > 0) {
      const rawIds = records.map((r) => String(r.studentId || r.id).trim()).filter(Boolean);
      const numericIds = rawIds.filter((id) => /^\d+$/.test(id)).map((id) => BigInt(id));
      const uuidIds = rawIds.filter((id) => !/^\d+$/.test(id));

      const matchedStudents = await prisma.student.findMany({
        where: {
          OR: [
            ...(numericIds.length > 0 ? [{ student_id: { in: numericIds } }] : []),
            ...(uuidIds.length > 0 ? [{ public_id: { in: uuidIds } }] : []),
          ],
        },
        select: { student_id: true, public_id: true },
      });

      const studentIdMap = new Map();
      matchedStudents.forEach((st) => {
        studentIdMap.set(st.student_id.toString(), st.student_id);
        if (st.public_id) studentIdMap.set(st.public_id, st.student_id);
      });

      for (const rec of records) {
        const rawId = String(rec.studentId || rec.id).trim();
        const sId = studentIdMap.get(rawId) || (/^\d+$/.test(rawId) ? BigInt(rawId) : null);
        if (!sId) continue;

        await prisma.semesterAssessment.upsert({
          where: {
            student_id_class_id_semester: {
              student_id: sId,
              class_id: cId,
              semester: sem,
            },
          },
          update: {
            teacher_notes: rec.teacherNotes || '',
            evaluated_by: evalAccountId,
            updated_at: new Date(),
          },
          create: {
            student_id: sId,
            class_id: cId,
            semester: sem,
            teacher_notes: rec.teacherNotes || '',
            evaluated_by: evalAccountId,
          },
        });
        savedCount++;
      }
    }

    return {
      success: true,
      message: 'Lưu đánh giá cuối kỳ thành công vào cơ sở dữ liệu',
      savedCount,
    };
  }

  /**
   * Publish / Unpublish Monthly Assessments for the whole class
   */
  async publishMonthlyAssessments({ classId, month, year, isPublished = true, publishedBy = 40 }) {
    const targetClass = await this.resolveClass(classId);
    const cId = targetClass.class_id;
    const numMonth = Number(month) || 10;
    const numYear = Number(year) || 2026;
    const evalAccountId = await this.resolveEvaluatorAccountId(publishedBy, classId);

    const result = await prisma.monthlyAssessment.updateMany({
      where: {
        class_id: cId,
        month: numMonth,
        year: numYear,
      },
      data: {
        is_published: Boolean(isPublished),
        published_at: isPublished ? new Date() : null,
        updated_at: new Date(),
      },
    });

    if (isPublished) {
      (async () => {
        try {
          const assessments = await prisma.monthlyAssessment.findMany({
            where: { class_id: cId, month: numMonth, year: numYear, is_published: true },
            include: { student: true },
          });

          for (const item of assessments) {
            if (item.student?.account_id) {
              await notificationService.emitSystemNotification({
                recipientAccountIds: [item.student.account_id],
                creatorAccountId: evalAccountId,
                type: 'MONTHLY_ROSE_REPORT',
                title: `Sổ bé ngoan tháng ${numMonth}/${numYear}`,
                body: `Sổ bé ngoan và nhận xét tháng ${numMonth}/${numYear} của bé ${item.student.full_name} đã được công bố chính thức.`,
                data: {
                  type: 'MONTHLY_COMMENT_PUBLISHED',
                  studentId: item.student_id.toString(),
                  month: numMonth,
                  year: numYear,
                },
              });
            }
          }
        } catch (e) {
          logger.warn(
            { error: e.message },
            'Failed to emit publish notifications for monthly assessment',
          );
        }
      })();
    }

    return {
      success: true,
      isPublished: Boolean(isPublished),
      message: isPublished
        ? `Đã công bố Sổ Bé Ngoan tháng ${numMonth}/${numYear} cho cả lớp!`
        : `Đã gỡ công bố Sổ Bé Ngoan tháng ${numMonth}/${numYear}.`,
      updatedCount: result.count,
    };
  }

  /**
   * Publish / Unpublish Semester Assessments for the whole class
   */
  async publishSemesterAssessments({
    classId,
    semester = 'SEMESTER_1',
    isPublished = true,
    publishedBy = 40,
  }) {
    const targetClass = await this.resolveClass(classId);
    const cId = targetClass.class_id;
    const sem = semester === 'SEMESTER_2' ? 'SEMESTER_2' : 'SEMESTER_1';
    const semLabel = sem === 'SEMESTER_2' ? 'Học kỳ 2' : 'Học kỳ 1';
    const evalAccountId = await this.resolveEvaluatorAccountId(publishedBy, classId);

    const result = await prisma.semesterAssessment.updateMany({
      where: {
        class_id: cId,
        semester: sem,
      },
      data: {
        is_published: Boolean(isPublished),
        published_at: isPublished ? new Date() : null,
        updated_at: new Date(),
      },
    });

    if (isPublished) {
      (async () => {
        try {
          const assessments = await prisma.semesterAssessment.findMany({
            where: { class_id: cId, semester: sem, is_published: true },
            include: { student: true },
          });

          for (const item of assessments) {
            if (item.student?.account_id) {
              await notificationService.emitSystemNotification({
                recipientAccountIds: [item.student.account_id],
                creatorAccountId: evalAccountId,
                type: 'SEMESTER_REPORT_PUBLISHED',
                title: `Kết quả đánh giá ${semLabel}`,
                body: `Kết quả đánh giá tổng kết ${semLabel} của bé ${item.student.full_name} đã được công bố chính thức.`,
                data: {
                  type: 'SEMESTER_REPORT_PUBLISHED',
                  studentId: item.student_id.toString(),
                  semester: sem,
                },
              });
            }
          }
        } catch (e) {
          logger.warn(
            { error: e.message },
            'Failed to emit publish notifications for semester assessment',
          );
        }
      })();
    }

    return {
      success: true,
      isPublished: Boolean(isPublished),
      message: isPublished
        ? `Đã công bố kết quả đánh giá ${semLabel} cho cả lớp!`
        : `Đã gỡ công bố kết quả đánh giá ${semLabel}.`,
      updatedCount: result.count,
    };
  }
}

export const assessmentService = new AssessmentService();
export default assessmentService;
