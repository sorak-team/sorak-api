import assert from 'node:assert/strict';
import prisma from '../src/config/prisma.js';
import assessmentService from '../src/services/assessment.service.js';
import attendanceService from '../src/services/attendance.service.js';
import { classService } from '../src/services/class.service.js';
import parentService from '../src/services/parent.service.js';

async function main() {
  const approvedPlan = await prisma.classThemePlan.findFirst({
    where: {
      status: 'APPROVED',
      class: {
        deleted_at: null,
        student_enrollments: {
          some: {
            left_at: null,
            student: {
              deleted_at: null,
              account: { is_active: true, deleted_at: null },
            },
          },
        },
      },
      theme: {
        sub_themes: {
          some: {
            activities: { some: {} },
          },
        },
      },
    },
    include: {
      class: true,
      theme: {
        include: {
          sub_themes: {
            include: {
              activities: {
                take: 1,
                orderBy: { id: 'asc' },
              },
            },
          },
        },
      },
    },
    orderBy: { id: 'asc' },
  });

  const sampleSubTheme = approvedPlan?.theme?.sub_themes?.find((st) => st.activities?.length > 0);
  const sampleSlot = sampleSubTheme?.activities?.[0] || null;

  const sampleEnrollment = approvedPlan
    ? await prisma.studentEnrollment.findFirst({
        where: {
          class_id: approvedPlan.class_id,
          left_at: null,
          student: {
            deleted_at: null,
            account: { is_active: true, deleted_at: null },
          },
        },
        include: {
          student: {
            include: { account: true },
          },
        },
      })
    : null;

  const evaluator = await prisma.account.findFirst({
    where: { is_active: true, deleted_at: null },
    orderBy: { account_id: 'asc' },
  });

  if (!approvedPlan || !sampleSlot || !sampleEnrollment || !evaluator) {
    throw new Error(
      'Không đủ dữ liệu mẫu (class_theme_plans APPROVED / sub_theme_activities / student_enrollments / accounts) để kiểm thử.',
    );
  }

  const classId = approvedPlan.class.public_id || approvedPlan.class_id.toString();
  const student = sampleEnrollment.student;
  const studentPublicOrId = student.public_id || student.student_id.toString();
  const parentAccountSub = student.account.public_id;
  const testDateStr = '2099-12-31';
  const testDate = new Date(`${testDateStr}T00:00:00.000Z`);
  const createdSlotIds = [];

  try {
    // 1. Tạo 2 lần tổ chức cho CÙNG 1 hoạt động (activity_id) trong CÙNG 1 ngày (2099-12-31)
    const slot1Rows = await prisma.$queryRawUnsafe(
      `INSERT INTO sub_theme_activities
        (class_id, sub_theme_id, activity_id, created_by, scheduled_date, day_of_week, routine_slot, order_index, status)
       VALUES ($1, $2, $3, $4, $5, 'THURSDAY', 'MORNING_EXERCISE'::daily_routine_slot_enum, 1, 'SCHEDULED')
       RETURNING id`,
      approvedPlan.class_id,
      sampleSlot.sub_theme_id,
      sampleSlot.activity_id,
      evaluator.account_id,
      testDate,
    );
    const slot2Rows = await prisma.$queryRawUnsafe(
      `INSERT INTO sub_theme_activities
        (class_id, sub_theme_id, activity_id, created_by, scheduled_date, day_of_week, routine_slot, order_index, status)
       VALUES ($1, $2, $3, $4, $5, 'THURSDAY', 'AFTERNOON_ACTIVITY'::daily_routine_slot_enum, 2, 'SCHEDULED')
       RETURNING id`,
      approvedPlan.class_id,
      sampleSlot.sub_theme_id,
      sampleSlot.activity_id,
      evaluator.account_id,
      testDate,
    );

    const slot1Id = slot1Rows[0].id;
    const slot2Id = slot2Rows[0].id;
    const slot1IdStr = slot1Id.toString();
    const slot2IdStr = slot2Id.toString();
    const activityIdStr = sampleSlot.activity_id.toString();
    createdSlotIds.push(slot1Id, slot2Id);

    // 2. Đánh giá TIẾT 1 qua assessmentService (chưa đánh giá tiết 2)
    await assessmentService.saveAssessmentRecords({
      classId,
      slotId: slot1IdStr,
      activityId: activityIdStr,
      date: testDateStr,
      evaluatedBy: evaluator.account_id.toString(),
      records: [
        {
          studentId: studentPublicOrId,
          status: 'NOT_ACHIEVED',
          note: 'Test API tiết 1',
        },
      ],
    });

    // Kiểm tra tiết 1 đã lưu, tiết 2 vẫn trống (không rò rỉ hoặc ghi đè)
    const slot1Records = await assessmentService.getSlotAssessmentRecords({
      classId,
      slotId: slot1IdStr,
      activityId: activityIdStr,
      date: testDateStr,
    });
    const slot2RecordsBefore = await assessmentService.getSlotAssessmentRecords({
      classId,
      slotId: slot2IdStr,
      activityId: activityIdStr,
      date: testDateStr,
    });
    assert.equal(slot1Records.records.length, 1);
    assert.equal(slot1Records.records[0].status, 'NOT_ACHIEVED');
    assert.equal(slot2RecordsBefore.records.length, 0, 'Tiết 2 chưa đánh giá phải trả về rỗng');

    // Kiểm tra getTimetableOverview: chỉ tiết 1 COMPLETED, tiết 2 vẫn SCHEDULED
    const timetableAfterSlot1 = await attendanceService.getTimetableOverview({
      classId,
      date: testDateStr,
      startDate: '2099-12-28',
      endDate: '2100-01-03',
    });
    const ttSlot1 = timetableAfterSlot1.slots.find((s) => s.id === slot1IdStr);
    const ttSlot2 = timetableAfterSlot1.slots.find((s) => s.id === slot2IdStr);
    assert.equal(ttSlot1?.status, 'COMPLETED');
    assert.equal(
      ttSlot2?.status,
      'SCHEDULED',
      'Tiết 2 chưa đánh giá không được tự đánh dấu COMPLETED',
    );

    // Kiểm tra classService.getDailyReport: tiết 2 chưa đánh giá phải là PENDING, không mượn kết quả tiết 1
    const dailyReportAfterSlot1 = await classService.getDailyReport(classId, { date: testDateStr });
    const studentRow1 = dailyReportAfterSlot1.students.find(
      (st) => st.id === student.student_id.toString(),
    );
    assert.ok(studentRow1, 'Phải tìm thấy học sinh trong getDailyReport');
    const drSlot1Before = studentRow1.assessments.find((a) => a.slotId === slot1IdStr);
    const drSlot2Before = studentRow1.assessments.find((a) => a.slotId === slot2IdStr);
    assert.equal(drSlot1Before?.status, 'NOT_ACHIEVED');
    assert.equal(drSlot1Before?.isAssessed, true);
    assert.equal(
      drSlot2Before?.status,
      'PENDING',
      'getDailyReport không được rò rỉ kết quả tiết 1 sang tiết 2',
    );
    assert.equal(drSlot2Before?.isAssessed, false);

    // 3. Đánh giá TIẾT 2 qua assessmentService và xác nhận tiết 1 không bị ghi đè
    await assessmentService.saveAssessmentRecords({
      classId,
      slotId: slot2IdStr,
      activityId: activityIdStr,
      date: testDateStr,
      evaluatedBy: evaluator.account_id.toString(),
      records: [
        {
          studentId: studentPublicOrId,
          status: 'ACHIEVED',
          note: 'Test API tiết 2',
        },
      ],
    });

    const slot1AfterSlot2 = await assessmentService.getSlotAssessmentRecords({
      classId,
      slotId: slot1IdStr,
      activityId: activityIdStr,
      date: testDateStr,
    });
    const slot2AfterSlot2 = await assessmentService.getSlotAssessmentRecords({
      classId,
      slotId: slot2IdStr,
      activityId: activityIdStr,
      date: testDateStr,
    });
    assert.equal(
      slot1AfterSlot2.records[0].status,
      'NOT_ACHIEVED',
      'Tiết 1 không được bị tiết 2 ghi đè',
    );
    assert.equal(slot1AfterSlot2.records[0].note, 'Test API tiết 1');
    assert.equal(slot2AfterSlot2.records[0].status, 'ACHIEVED');
    assert.equal(slot2AfterSlot2.records[0].note, 'Test API tiết 2');

    // 4. Cập nhật TIẾT 2 qua classService.saveStudentDailyReport theo slotId -> tiết 1 vẫn giữ nguyên
    await classService.saveStudentDailyReport(
      classId,
      {
        date: testDateStr,
        studentId: student.student_id.toString(),
        assessments: [
          {
            slotId: slot2IdStr,
            activityId: activityIdStr,
            status: 'OUTSTANDING',
            notes: 'Cập nhật tiết 2 qua daily-report',
          },
        ],
      },
      evaluator.account_id.toString(),
    );

    const dailyReportBoth = await classService.getDailyReport(classId, { date: testDateStr });
    const studentRow2 = dailyReportBoth.students.find(
      (st) => st.id === student.student_id.toString(),
    );
    const drSlot1After = studentRow2.assessments.find((a) => a.slotId === slot1IdStr);
    const drSlot2After = studentRow2.assessments.find((a) => a.slotId === slot2IdStr);
    assert.equal(drSlot1After?.status, 'NOT_ACHIEVED');
    assert.equal(drSlot2After?.status, 'OUTSTANDING');

    // 5. Kiểm tra parentService.getSchedule trả đủ 2 slotAssessments với slotId & routineSlot chính xác
    const parentSchedule = await parentService.getSchedule(parentAccountSub, {
      classId,
      date: testDateStr,
      startDate: '2099-12-28',
      endDate: '2100-01-03',
    });
    const parentSlot1 = parentSchedule.slotAssessments.find((sa) => sa.slotId === slot1IdStr);
    const parentSlot2 = parentSchedule.slotAssessments.find((sa) => sa.slotId === slot2IdStr);
    assert.ok(
      parentSlot1 && parentSlot2,
      'Phụ huynh phải nhận được đủ 2 kết quả độc lập trong ngày',
    );
    assert.equal(parentSlot1.routineSlot, 'MORNING_EXERCISE');
    assert.equal(parentSlot1.status, 'NOT_ACHIEVED');
    assert.equal(parentSlot2.routineSlot, 'AFTERNOON_ACTIVITY');
    assert.equal(parentSlot2.status, 'OUTSTANDING');

    // 6. Xác nhận unique constraint uq_student_sub_theme_activity vẫn chặn chèn trùng trên cùng 1 tiết
    let duplicateRejected = false;
    try {
      await prisma.$executeRawUnsafe(
        `INSERT INTO daily_assessments
          (student_id, activity_id, sub_theme_activity_id, assessment_date, status, notes, evaluated_by)
         VALUES ($1, $2, $3, $4, 'OUTSTANDING'::daily_assessment_status_enum, 'Trùng slot 1', $5)`,
        student.student_id,
        sampleSlot.activity_id,
        slot1Id,
        testDate,
        evaluator.account_id,
      );
    } catch (err) {
      duplicateRejected = true;
      assert.match(err.message, /uq_student_sub_theme_activity|23505/);
    }
    assert.equal(
      duplicateRejected,
      true,
      'Phải chặn trùng trên cùng (student_id, sub_theme_activity_id)',
    );

    // 7. Xóa đánh giá TIẾT 1 qua assessmentService.clearAssessmentRecords -> TIẾT 2 phải còn nguyên
    await assessmentService.clearAssessmentRecords({
      classId,
      slotId: slot1IdStr,
      activityId: activityIdStr,
      date: testDateStr,
    });
    const slot1AfterClear = await assessmentService.getSlotAssessmentRecords({
      classId,
      slotId: slot1IdStr,
      activityId: activityIdStr,
      date: testDateStr,
    });
    const slot2AfterClear = await assessmentService.getSlotAssessmentRecords({
      classId,
      slotId: slot2IdStr,
      activityId: activityIdStr,
      date: testDateStr,
    });
    assert.equal(slot1AfterClear.records.length, 0);
    assert.equal(slot2AfterClear.records.length, 1);
    assert.equal(slot2AfterClear.records[0].status, 'OUTSTANDING');

    console.log(
      'PASS: Đã kiểm thử DB + Service/API (assessmentService, attendanceService, classService, parentService) khi cùng 1 hoạt động diễn ra 2 lần/ngày — lưu/đọc/cập nhật/xóa độc lập, không trùng hay ghi đè.',
    );
  } finally {
    if (createdSlotIds.length > 0) {
      await prisma.$executeRawUnsafe(
        `DELETE FROM daily_assessments WHERE sub_theme_activity_id = ANY($1::bigint[])`,
        createdSlotIds,
      );
      await prisma.$executeRawUnsafe(
        `DELETE FROM sub_theme_activities WHERE id = ANY($1::bigint[])`,
        createdSlotIds,
      );
    }
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error('FAIL:', err);
  process.exit(1);
});
