import prisma from '../config/prisma.js';

export class StatisticsService {
  /**
   * Helper: Tìm năm học mục tiêu theo ID hoặc publicId hoặc lấy năm học Active
   */
  async resolveSchoolYear(schoolYearId) {
    let schoolYear = null;
    if (schoolYearId) {
      const isNum = /^\d+$/.test(String(schoolYearId));
      schoolYear = await prisma.schoolYear.findFirst({
        where: {
          OR: [
            isNum ? { school_year_id: BigInt(schoolYearId) } : undefined,
            { name: String(schoolYearId) },
            { name: { contains: String(schoolYearId) } },
          ].filter(Boolean),
          deleted_at: null,
        },
      });
    }

    if (!schoolYear) {
      schoolYear =
        (await prisma.schoolYear.findFirst({
          where: { status: 'ACTIVE', deleted_at: null },
        })) ||
        (await prisma.schoolYear.findFirst({
          where: { deleted_at: null },
          orderBy: { start_date: 'desc' },
        }));
    }

    return schoolYear;
  }

  /**
   * Lấy dữ liệu Tổng quan Toàn trường (School-wide Dashboard Overview)
   */
  async getSchoolOverview({ schoolYearId }) {
    const schoolYear = await this.resolveSchoolYear(schoolYearId);
    if (!schoolYear) {
      return {
        summary: {},
        monthlyStudentMatrix: { months: [], classes: [], footer: {} },
        planStatistics: {},
        assessmentStatistics: {},
        childrenNeedingSupport: [],
        childrenOutstanding: [],
      };
    }

    const yearId = schoolYear.school_year_id;
    const yearStart = new Date(schoolYear.start_date);
    const yearEnd = new Date(schoolYear.end_date);
    const startYearNum = yearStart.getFullYear();
    const endYearNum = yearEnd.getFullYear();

    // 1 & 2. Danh sách lớp học trong năm học và tổng số giáo viên (chạy song song)
    const isCompletedYear = schoolYear.status === 'COMPLETED' || schoolYear.status === 'ENDED';
    const [classes, totalTeachersCount] = await Promise.all([
      prisma.class.findMany({
        where: { school_year_id: yearId, deleted_at: null },
        include: {
          teacher_classes: {
            ...(isCompletedYear ? {} : { where: { left_at: null } }),
            include: { teacher: true },
          },
          student_enrollments: {
            where: { student: { deleted_at: null } },
            include: { student: true },
          },
        },
        orderBy: [{ age_group: 'asc' }, { name: 'asc' }],
      }),
      prisma.teacher.count({
        where: { deleted_at: null },
      }),
    ]);

    const AGE_GROUP_ORDER = { NHA_TRE: 1, MAM: 2, CHOI: 3, LA: 4 };
    classes.sort((a, b) => {
      const orderA = AGE_GROUP_ORDER[a.age_group] || 99;
      const orderB = AGE_GROUP_ORDER[b.age_group] || 99;
      if (orderA !== orderB) return orderA - orderB;
      return (a.name || '').localeCompare(b.name || '', 'vi', { numeric: true });
    });

    const classesWithTeacher = classes.filter((c) => (c.teacher_classes || []).length > 0).length;

    // 3. Tính ma trận sĩ số 9 tháng (Tháng 9 -> Tháng 5)
    // Tháng 9, 10, 11, 12 thuộc startYearNum; Tháng 1, 2, 3, 4, 5 thuộc endYearNum
    const monthConfigs = [
      { month: 9, year: startYearNum, label: 'Tháng 9' },
      { month: 10, year: startYearNum, label: 'Tháng 10' },
      { month: 11, year: startYearNum, label: 'Tháng 11' },
      { month: 12, year: startYearNum, label: 'Tháng 12' },
      { month: 1, year: endYearNum, label: 'Tháng 01' },
      { month: 2, year: endYearNum, label: 'Tháng 02' },
      { month: 3, year: endYearNum, label: 'Tháng 03' },
      { month: 4, year: endYearNum, label: 'Tháng 04' },
      { month: 5, year: endYearNum, label: 'Tháng 05' },
    ];

    const now = new Date();
    const currentYear = now.getFullYear();
    const currentMonth = now.getMonth() + 1; // 1-12

    // Helper kiểm tra xem tháng có phải tương lai không
    const isFutureMonth = (mNum, yNum) => {
      if (yNum > currentYear) return true;
      if (yNum === currentYear && mNum > currentMonth) return true;
      return false;
    };

    const matrixClasses = [];
    const monthlyTotalCounts = monthConfigs.map(() => ({
      total: 0,
      female: 0,
      male: 0,
      isFuture: false,
    }));
    const monthlyIncreaseCounts = monthConfigs.map(() => 0);
    const monthlyDecreaseCounts = monthConfigs.map(() => 0);

    let totalStudentsAllSchool = 0;
    let totalFemaleAllSchool = 0;
    let totalMaleAllSchool = 0;

    for (const cls of classes) {
      const enrollments = cls.student_enrollments || [];
      const classMonthsData = [];

      monthConfigs.forEach((mCfg, mIdx) => {
        const isFuture = isFutureMonth(mCfg.month, mCfg.year);

        if (isFuture) {
          classMonthsData.push({
            month: mCfg.month,
            label: '-',
            female: 0,
            total: 0,
            isFuture: true,
          });
          monthlyTotalCounts[mIdx].isFuture = true;
          return;
        }

        // Tính ngày đầu và cuối của tháng khảo sát
        const mStart = new Date(mCfg.year, mCfg.month - 1, 1);
        const mEnd = new Date(mCfg.year, mCfg.month, 0, 23, 59, 59);

        // Học sinh đang học trong tháng này
        const activeInMonth = enrollments.filter((en) => {
          const enDate = en.enrolled_at ? new Date(en.enrolled_at) : new Date(en.created_at);
          if (enDate > mEnd) return false;
          if (en.left_at && new Date(en.left_at) < mStart) return false;
          return true;
        });

        const femaleCount = activeInMonth.filter((en) => {
          const g = en.student?.gender;
          return (
            g === 'FEMALE' ||
            g === 'Nữ' ||
            g?.toLowerCase() === 'female' ||
            g?.toLowerCase() === 'nữ'
          );
        }).length;

        const totalCount = activeInMonth.length;
        const maleCount = totalCount - femaleCount;

        classMonthsData.push({
          month: mCfg.month,
          label: `${femaleCount}/${totalCount}`,
          female: femaleCount,
          total: totalCount,
          isFuture: false,
        });

        monthlyTotalCounts[mIdx].total += totalCount;
        monthlyTotalCounts[mIdx].female += femaleCount;
        monthlyTotalCounts[mIdx].male += maleCount;

        // Tính TĂNG: Học sinh nhập học trong tháng này
        const increasedThisMonth = enrollments.filter((en) => {
          const enDate = en.enrolled_at ? new Date(en.enrolled_at) : new Date(en.created_at);
          return enDate >= mStart && enDate <= mEnd;
        }).length;
        monthlyIncreaseCounts[mIdx] += increasedThisMonth;

        // Tính GIẢM: Chỉ đếm học sinh thôi học (DROPPED_OUT) hoặc chuyển trường (TRANSFERRED_SCHOOL) trong tháng này
        const decreasedThisMonth = enrollments.filter((en) => {
          if (!en.left_at) return false;
          if (en.status !== 'DROPPED_OUT' && en.status !== 'TRANSFERRED_SCHOOL') return false;
          const leftDate = new Date(en.left_at);
          return leftDate >= mStart && leftDate <= mEnd;
        }).length;
        monthlyDecreaseCounts[mIdx] += decreasedThisMonth;
      });

      const teacherNames = (cls.teacher_classes || [])
        .map((tc) => tc.teacher?.full_name)
        .filter(Boolean);
      const teacherName =
        teacherNames.length > 0 ? teacherNames.join(', ') : 'Chưa phân công giáo viên';

      matrixClasses.push({
        classId: cls.class_id.toString(),
        publicId: cls.public_id,
        name: cls.name,
        ageGroup: cls.age_group,
        roomNumber: cls.room_number,
        teacherName,
        teacherNames,
        monthsData: classMonthsData,
      });
    }

    // Chuẩn hóa dòng TỔNG SỐ, TĂNG, GIẢM
    const totalRow = monthConfigs.map((mCfg, idx) => {
      if (monthlyTotalCounts[idx].isFuture)
        return { month: mCfg.month, label: '-', isFuture: true };
      return {
        month: mCfg.month,
        label: `${monthlyTotalCounts[idx].female}/${monthlyTotalCounts[idx].total}`,
        female: monthlyTotalCounts[idx].female,
        total: monthlyTotalCounts[idx].total,
        isFuture: false,
      };
    });

    const increaseRow = monthConfigs.map((mCfg, idx) => {
      if (monthlyTotalCounts[idx].isFuture)
        return { month: mCfg.month, label: '-', isFuture: true };
      // Tháng 9 nếu là tháng đầu năm học, số tăng có thể hiển thị số nhập học hoặc dấu gạch
      return {
        month: mCfg.month,
        label: String(monthlyIncreaseCounts[idx]),
        count: monthlyIncreaseCounts[idx],
        isFuture: false,
      };
    });

    const decreaseRow = monthConfigs.map((mCfg, idx) => {
      if (monthlyTotalCounts[idx].isFuture)
        return { month: mCfg.month, label: '-', isFuture: true };
      return {
        month: mCfg.month,
        label: String(monthlyDecreaseCounts[idx]),
        count: monthlyDecreaseCounts[idx],
        isFuture: false,
      };
    });

    // 4, 5 & 6. Truy vấn song song Kế hoạch giáo dục, Đánh giá trẻ (lọc theo năm học, không join text lớn) và Chuyên cần (groupBy)
    const classIds = classes.map((c) => c.class_id);

    // Thu thập danh sách học sinh duy nhất từ các lớp đã tải ở bước 1
    const studentInfoMap = new Map();
    for (const cls of classes) {
      for (const en of cls.student_enrollments || []) {
        if (!en.student) continue;
        const sidKey = en.student.student_id.toString();
        if (!studentInfoMap.has(sidKey)) {
          studentInfoMap.set(sidKey, {
            student: en.student,
            className: cls.name || 'Chưa xếp lớp',
            classId: cls.class_id.toString(),
            classPublicId: cls.public_id,
          });
        }
      }
    }
    const studentIds = Array.from(studentInfoMap.values()).map((v) => v.student.student_id);

    // Tính cơ cấu giới tính toàn trường theo danh sách học sinh thuộc năm học (bao gồm cả học sinh đã COMPLETED có left_at)
    totalStudentsAllSchool = studentInfoMap.size;
    totalFemaleAllSchool = Array.from(studentInfoMap.values()).filter(({ student }) => {
      const g = student?.gender;
      return (
        g === 'FEMALE' || g === 'Nữ' || g?.toLowerCase() === 'female' || g?.toLowerCase() === 'nữ'
      );
    }).length;
    totalMaleAllSchool = totalStudentsAllSchool - totalFemaleAllSchool;

    // Map student -> enrollments trong năm học để phân bổ lượt đánh giá về đúng lớp
    const studentEnrollmentsMap = new Map();
    for (const cls of classes) {
      for (const en of cls.student_enrollments || []) {
        if (!en.student) continue;
        const sidKey = en.student.student_id.toString();
        if (!studentEnrollmentsMap.has(sidKey)) {
          studentEnrollmentsMap.set(sidKey, []);
        }
        studentEnrollmentsMap.get(sidKey).push({
          classId: cls.class_id.toString(),
          enrolledAt: en.enrolled_at ? new Date(en.enrolled_at) : new Date(en.created_at),
          leftAt: en.left_at ? new Date(en.left_at) : null,
        });
      }
    }

    const [plans, dailyAssessments, attendanceGrouped, classThemeContents, yearGoals] =
      classIds.length > 0
        ? await Promise.all([
            prisma.classThemePlan.findMany({
              where: { class_id: { in: classIds } },
              select: { class_id: true, status: true },
            }),
            studentIds.length > 0
              ? prisma.dailyAssessment.findMany({
                  where: {
                    student_id: { in: studentIds },
                    assessment_date: { gte: yearStart, lte: yearEnd },
                  },
                  select: {
                    student_id: true,
                    goal_id: true,
                    activity_id: true,
                    status: true,
                    assessment_date: true,
                  },
                  orderBy: { assessment_date: 'asc' },
                })
              : Promise.resolve([]),
            prisma.attendance.groupBy({
              by: ['class_id', 'status'],
              where: {
                class_id: { in: classIds },
                date: { gte: yearStart, lte: yearEnd },
                deleted_at: null,
              },
              _count: { _all: true },
            }),
            prisma.classThemeContent.findMany({
              where: { class_id: { in: classIds } },
              select: {
                class_id: true,
                content: { select: { goal_id: true } },
              },
            }),
            prisma.educationalGoal.findMany({
              where: { school_year_id: yearId, deleted_at: null },
              select: { goal_id: true, age_group: true },
            }),
          ])
        : [[], [], [], [], []];

    // Tải metadata Goal & Activity một lần duy nhất cho các ID thực sự xuất hiện
    const uniqueGoalIds = [...new Set(dailyAssessments.map((a) => a.goal_id).filter(Boolean))];
    const uniqueActivityIds = [
      ...new Set(
        dailyAssessments.filter((a) => !a.goal_id && a.activity_id).map((a) => a.activity_id),
      ),
    ];

    const [goalsList, activitiesList] = await Promise.all([
      uniqueGoalIds.length > 0
        ? prisma.educationalGoal.findMany({
            where: { goal_id: { in: uniqueGoalIds } },
            select: { goal_id: true, goal_code: true, title: true, domain: true },
          })
        : Promise.resolve([]),
      uniqueActivityIds.length > 0
        ? prisma.educationalActivity.findMany({
            where: { activity_id: { in: uniqueActivityIds } },
            select: {
              activity_id: true,
              title: true,
              content: {
                select: {
                  goal_id: true,
                  goal: {
                    select: {
                      goal_id: true,
                      goal_code: true,
                      title: true,
                      domain: true,
                    },
                  },
                },
              },
            },
          })
        : Promise.resolve([]),
    ]);

    const goalMetaMap = new Map(goalsList.map((g) => [g.goal_id.toString(), g]));
    const activityMetaMap = new Map(activitiesList.map((act) => [act.activity_id.toString(), act]));

    const assessmentsByStudent = new Map();
    for (const a of dailyAssessments) {
      const sidKey = a.student_id.toString();
      if (!assessmentsByStudent.has(sidKey)) {
        assessmentsByStudent.set(sidKey, []);
      }
      assessmentsByStudent.get(sidKey).push(a);
    }

    const totalPlans = plans.length;
    const approvedPlans = plans.filter((p) => p.status === 'APPROVED').length;
    const pendingPlans = plans.filter((p) => p.status === 'PENDING_APPROVAL').length;
    const rejectedPlans = plans.filter((p) => p.status === 'REJECTED').length;
    const draftPlans = plans.filter((p) => p.status === 'DRAFT').length;
    const planApprovalRate = totalPlans > 0 ? Math.round((approvedPlans / totalPlans) * 100) : 0;

    // Nhóm kế hoạch theo lớp
    const plansByClass = classes.map((cls) => {
      const clsPlans = plans.filter((p) => String(p.class_id) === String(cls.class_id));
      const approved = clsPlans.filter((p) => p.status === 'APPROVED').length;
      const pending = clsPlans.filter((p) => p.status === 'PENDING_APPROVAL').length;
      const rejected = clsPlans.filter((p) => p.status === 'REJECTED').length;
      const draft = clsPlans.filter((p) => p.status === 'DRAFT').length;
      const teacherNames = (cls.teacher_classes || [])
        .map((tc) => tc.teacher?.full_name)
        .filter(Boolean);
      const teacherName =
        teacherNames.length > 0 ? teacherNames.join(', ') : 'Chưa phân công giáo viên';

      return {
        classId: cls.class_id.toString(),
        className: cls.name,
        ageGroup: cls.age_group,
        teacherName,
        totalPlans: clsPlans.length,
        approved,
        pending,
        rejected,
        draft,
        statusText:
          pending > 0
            ? 'Chờ phê duyệt'
            : rejected > 0
              ? 'Cần chỉnh sửa'
              : approved > 0
                ? 'Đã phê duyệt'
                : 'Chưa nộp',
      };
    });

    // 5. Thống kê Đánh giá phát triển trẻ (DailyAssessment) & Lọc Trẻ Vượt Trội / Cần Hỗ Trợ
    let totalDailyAssessments = 0;
    let totalAchievedAssessments = 0;
    let totalOutstandingAssessments = 0;
    let totalNotAchievedAssessments = 0;

    const domainStats = {
      PHYSICAL: { name: 'Thể chất', total: 0, achieved: 0, outstanding: 0, notAchieved: 0 },
      COGNITIVE: { name: 'Nhận thức', total: 0, achieved: 0, outstanding: 0, notAchieved: 0 },
      LANGUAGE: { name: 'Ngôn ngữ', total: 0, achieved: 0, outstanding: 0, notAchieved: 0 },
      SOCIO_EMOTIONAL: {
        name: 'Tình cảm - Xã hội',
        total: 0,
        achieved: 0,
        outstanding: 0,
        notAchieved: 0,
      },
      AESTHETIC: { name: 'Thẩm mỹ', total: 0, achieved: 0, outstanding: 0, notAchieved: 0 },
      GENERAL: { name: 'Phát triển chung', total: 0, achieved: 0, outstanding: 0, notAchieved: 0 },
    };

    const childrenNeedingSupport = [];
    const childrenOutstanding = [];

    for (const [
      sidKey,
      { student: st, className, classId, classPublicId },
    ] of studentInfoMap.entries()) {
      const rawAssessments = assessmentsByStudent.get(sidKey) || [];
      const assessments = rawAssessments.filter(
        (a) => a.status === 'ACHIEVED' || a.status === 'NOT_ACHIEVED' || a.status === 'OUTSTANDING',
      );
      if (assessments.length === 0) continue;

      totalDailyAssessments += assessments.length;

      // Gom hoạt động theo từng mục tiêu (EducationalGoal)
      const goalsMap = new Map();
      for (const a of assessments) {
        if (a.status === 'ACHIEVED') totalAchievedAssessments++;
        else if (a.status === 'OUTSTANDING') totalOutstandingAssessments++;
        else if (a.status === 'NOT_ACHIEVED') totalNotAchievedAssessments++;

        const activityMeta = a.activity_id ? activityMetaMap.get(a.activity_id.toString()) : null;
        const goalMeta =
          (a.goal_id ? goalMetaMap.get(a.goal_id.toString()) : null) ||
          activityMeta?.content?.goal ||
          null;
        const resolvedGoalId =
          goalMeta?.goal_id || a.goal_id || activityMeta?.content?.goal_id || null;
        const domainKey = goalMeta?.domain;
        if (domainKey && domainStats[domainKey]) {
          domainStats[domainKey].total++;
          if (a.status === 'ACHIEVED') domainStats[domainKey].achieved++;
          else if (a.status === 'OUTSTANDING') domainStats[domainKey].outstanding++;
          else if (a.status === 'NOT_ACHIEVED') domainStats[domainKey].notAchieved++;
        }

        const gId = resolvedGoalId ? String(resolvedGoalId) : `activity_${a.activity_id}`;
        if (!goalsMap.has(gId)) {
          goalsMap.set(gId, {
            goalId: resolvedGoalId ? resolvedGoalId.toString() : null,
            goalCode: goalMeta?.goal_code || 'MT',
            title: goalMeta?.title || activityMeta?.title || 'Mục tiêu',
            domain: goalMeta?.domain || 'GENERAL',
            activities: [],
          });
        }
        goalsMap.get(gId).activities.push(a);
      }

      // Đánh giá từng mục tiêu theo quy tắc BA:
      // "Đối với 1 mục tiêu được tính là vượt trội: 40% hoạt động giáo dục trên 1 mục tiêu tính sẽ là vượt trội"
      const goalResults = [];
      let hasConsecutiveNotAchievedAttempts = false;
      const consecutiveGoalNames = [];
      for (const [gId, gData] of goalsMap.entries()) {
        const acts = [...gData.activities].sort(
          (a, b) => new Date(a.assessment_date || 0) - new Date(b.assessment_date || 0),
        );
        const totalActs = acts.length;
        const outstandingActs = acts.filter((x) => x.status === 'OUTSTANDING').length;
        const notAchievedActs = acts.filter((x) => x.status === 'NOT_ACHIEVED').length;

        const isGoalNotAchieved = notAchievedActs > 0 && notAchievedActs / totalActs > 0.4; // Có dấu hiệu chưa đạt rõ rệt
        const isGoalOutstanding =
          !isGoalNotAchieved && totalActs > 0 && outstandingActs / totalActs >= 0.4;

        // Liên tục chưa đạt ở 2 lượt đánh giá gần nhất trên cùng 1 mục tiêu (đồng bộ với Đánh giá học kỳ)
        const isConsecutiveAttempts =
          totalActs >= 2 &&
          acts[totalActs - 1].status === 'NOT_ACHIEVED' &&
          acts[totalActs - 2].status === 'NOT_ACHIEVED';
        if (isConsecutiveAttempts) {
          hasConsecutiveNotAchievedAttempts = true;
          consecutiveGoalNames.push(gData.goalCode || gData.title);
        }

        const finalStatus = isGoalNotAchieved
          ? 'NOT_ACHIEVED'
          : isGoalOutstanding
            ? 'OUTSTANDING'
            : 'ACHIEVED';

        goalResults.push({
          goalId: gId,
          domain: gData.domain,
          status: finalStatus,
          isGoalOutstanding,
          isGoalNotAchieved,
        });
      }

      const totalGoals = goalResults.length;
      if (totalGoals === 0) continue;

      const notAchievedGoals = goalResults.filter((g) => g.status === 'NOT_ACHIEVED');
      const notAchievedPct = notAchievedGoals.length / totalGoals;

      // 1. Kiểm tra chuỗi mục tiêu chưa đạt liên tiếp (BA: "liên tục từ 3 trở lên")
      let maxConsecutiveNotAchieved = 0;
      let currConsecutive = 0;
      for (const g of goalResults) {
        if (g.status === 'NOT_ACHIEVED') {
          currConsecutive++;
          if (currConsecutive > maxConsecutiveNotAchieved)
            maxConsecutiveNotAchieved = currConsecutive;
        } else {
          currConsecutive = 0;
        }
      }

      // 2. Thống kê theo lĩnh vực của từng học sinh
      const studentDomains = {};
      for (const g of goalResults) {
        const d = g.domain;
        if (!studentDomains[d]) studentDomains[d] = { total: 0, outstanding: 0, notAchieved: 0 };
        studentDomains[d].total++;
        if (g.status === 'OUTSTANDING') studentDomains[d].outstanding++;
        if (g.status === 'NOT_ACHIEVED') studentDomains[d].notAchieved++;
      }

      const domainsWithNotAchieved = Object.entries(studentDomains).filter(
        ([d, v]) => v.notAchieved > 0,
      );
      const domainsWithHighNotAchieved = Object.entries(studentDomains).filter(
        ([d, v]) => v.total > 0 && v.notAchieved / v.total >= 0.2,
      );
      const domainsWithHighOutstanding = Object.entries(studentDomains).filter(
        ([d, v]) => v.total > 0 && v.outstanding / v.total >= 0.3,
      );
      const domainsWithOutstanding = Object.entries(studentDomains).filter(
        ([d, v]) => v.outstanding > 0,
      );

      // ====================================================================
      // TIÊU CHÍ NHÓM CẦN HỖ TRỢ:
      // - 20% tổng số mục tiêu là Chưa Đạt
      // - Hoặc có ít nhất 20% mục tiêu chưa đạt trên 1 lĩnh vực
      // - Hoặc xuất hiện chưa đạt trong ít nhất 2 lĩnh vực
      // - Hoặc liên tục chưa đạt ở 2 lượt đánh giá gần nhất trên cùng 1 mục tiêu / >= 3 mục tiêu liên tiếp
      // ====================================================================
      const supportReasons = [];
      if (hasConsecutiveNotAchievedAttempts) {
        supportReasons.push(
          `Chưa đạt liên tục ở các lượt đánh giá gần nhất (${consecutiveGoalNames.slice(0, 2).join(', ')})`,
        );
      }
      if (maxConsecutiveNotAchieved >= 3) {
        supportReasons.push(`Chưa đạt liên tục ${maxConsecutiveNotAchieved} mục tiêu đánh giá`);
      }
      if (domainsWithHighNotAchieved.length > 0) {
        const domainNames = domainsWithHighNotAchieved
          .map(([d]) => domainStats[d]?.name || d)
          .join(', ');
        supportReasons.push(`Cần hỗ trợ tăng cường lĩnh vực: ${domainNames}`);
      } else if (domainsWithNotAchieved.length >= 2) {
        supportReasons.push(
          `Cần theo dõi thêm ở ${domainsWithNotAchieved.length} lĩnh vực phát triển`,
        );
      } else if (notAchievedPct >= 0.2) {
        supportReasons.push(
          `Tỷ lệ chưa đạt chiếm ${Math.round(notAchievedPct * 100)}% tổng số mục tiêu`,
        );
      }

      if (supportReasons.length > 0) {
        childrenNeedingSupport.push({
          studentId: st.student_id.toString(),
          publicId: st.public_id,
          studentCode: st.student_code,
          fullName: st.full_name,
          gender: st.gender,
          className,
          classId,
          classPublicId,
          avatarUrl: st.avatar_url,
          totalGoals,
          notAchievedCount: notAchievedGoals.length,
          notAchievedPct: Math.round(notAchievedPct * 100),
          consecutiveNotAchieved: maxConsecutiveNotAchieved,
          supportType: domainsWithNotAchieved.length >= 2 ? 'Hỗ trợ toàn phần' : 'Cần hỗ trợ',
          reasons: supportReasons,
        });
      }

      // ====================================================================
      // TIÊU CHÍ NHÓM VƯỢT TRỘI:
      // - 100% mục tiêu đã đánh giá là Đạt trở lên (0 mục tiêu Chưa Đạt)
      // - Vượt trội 1 lĩnh vực: Có >= 30% mục tiêu đạt vượt trội trên 1 lĩnh vực
      // - Vượt trội toàn diện: Xuất hiện vượt trội ở >= 2 lĩnh vực (không cần tính %)
      // ====================================================================
      if (supportReasons.length === 0 && notAchievedGoals.length === 0 && totalGoals > 0) {
        const outReasons = [];
        let outstandingType = '';

        if (domainsWithOutstanding.length >= 2) {
          outstandingType = 'Vượt trội toàn diện';
          const domainNames = domainsWithOutstanding
            .map(([d]) => domainStats[d]?.name || d)
            .filter((n) => n && n !== 'GENERAL')
            .join(', ');
          outReasons.push(
            `Vượt trội ở ${domainsWithOutstanding.length} lĩnh vực: ${domainNames || 'Phát triển chung'}`,
          );
        } else if (domainsWithHighOutstanding.length === 1) {
          const rawD = domainsWithHighOutstanding[0][0];
          const domainName =
            domainStats[rawD]?.name || (rawD === 'GENERAL' ? 'Phát triển chung' : rawD);
          outstandingType =
            rawD === 'GENERAL' ? 'Vượt trội toàn diện' : `Vượt trội lĩnh vực ${domainName}`;
          outReasons.push(`Kết quả xuất sắc trong lĩnh vực ${domainName}`);
        }

        if (outReasons.length > 0) {
          const outstandingGoalCount = goalResults.filter((g) => g.status === 'OUTSTANDING').length;
          childrenOutstanding.push({
            studentId: st.student_id.toString(),
            publicId: st.public_id,
            studentCode: st.student_code,
            fullName: st.full_name,
            gender: st.gender,
            className,
            classId,
            classPublicId,
            avatarUrl: st.avatar_url,
            totalGoals,
            outstandingCount: outstandingGoalCount,
            outstandingType,
            reasons: outReasons,
          });
        }
      }
    }

    // 6. Thống kê Chuyên cần theo từng lớp trong năm học (School-wide Attendance by Class)
    const attendanceByClassMap = new Map();
    for (const row of attendanceGrouped) {
      const cidKey = row.class_id.toString();
      if (!attendanceByClassMap.has(cidKey)) {
        attendanceByClassMap.set(cidKey, {
          totalRecorded: 0,
          presentCount: 0,
          excusedCount: 0,
          unexcusedCount: 0,
        });
      }
      const bucket = attendanceByClassMap.get(cidKey);
      const count = row._count?._all || 0;
      bucket.totalRecorded += count;
      if (row.status === 'PRESENT') bucket.presentCount += count;
      else if (row.status === 'EXCUSED_ABSENCE') bucket.excusedCount += count;
      else if (row.status === 'UNEXCUSED_ABSENCE') bucket.unexcusedCount += count;
    }

    const classAttendanceList = [];
    let totalSchoolPresent = 0;
    let totalSchoolRecorded = 0;

    for (const cls of classes) {
      const bucket = attendanceByClassMap.get(cls.class_id.toString()) || {
        totalRecorded: 0,
        presentCount: 0,
        excusedCount: 0,
        unexcusedCount: 0,
      };
      const { totalRecorded, presentCount, excusedCount, unexcusedCount } = bucket;
      const attendanceRate =
        totalRecorded > 0 ? Math.round((presentCount / totalRecorded) * 100) : 100;

      totalSchoolPresent += presentCount;
      totalSchoolRecorded += totalRecorded;

      classAttendanceList.push({
        classId: cls.class_id.toString(),
        publicId: cls.public_id,
        className: cls.name,
        ageGroup: cls.age_group,
        totalStudents: (cls.student_enrollments || []).length,
        totalRecorded,
        presentCount,
        excusedCount,
        unexcusedCount,
        attendanceRate,
      });
    }

    const schoolAttendanceRate =
      totalSchoolRecorded > 0 ? Math.round((totalSchoolPresent / totalSchoolRecorded) * 100) : 100;

    // 7. Thống kê Đánh giá mục tiêu theo từng lớp (assessmentStatistics.byClass)
    const plannedGoalsByClassMap = new Map();
    for (const ctc of classThemeContents) {
      const goalId = ctc.content?.goal_id;
      if (!goalId) continue;
      const cidKey = ctc.class_id.toString();
      if (!plannedGoalsByClassMap.has(cidKey)) {
        plannedGoalsByClassMap.set(cidKey, new Set());
      }
      plannedGoalsByClassMap.get(cidKey).add(goalId.toString());
    }

    const goalsByAgeGroupMap = new Map();
    for (const g of yearGoals) {
      const ag = g.age_group || 'UNKNOWN';
      if (!goalsByAgeGroupMap.has(ag)) {
        goalsByAgeGroupMap.set(ag, new Set());
      }
      goalsByAgeGroupMap.get(ag).add(g.goal_id.toString());
    }

    const classAssessBucketMap = new Map();
    for (const cls of classes) {
      classAssessBucketMap.set(cls.class_id.toString(), {
        totalAssessments: 0,
        passCount: 0,
        assessedGoalIds: new Set(),
      });
    }

    for (const a of dailyAssessments) {
      const sidKey = a.student_id.toString();
      const enrollments = studentEnrollmentsMap.get(sidKey) || [];
      if (enrollments.length === 0) continue;

      let targetClassId = enrollments[0].classId;
      if (enrollments.length > 1 && a.assessment_date) {
        const assessTime = new Date(a.assessment_date).getTime();
        const matched = enrollments.find((en) => {
          const startOk = assessTime >= en.enrolledAt.getTime();
          const endOk = !en.leftAt || assessTime <= en.leftAt.getTime();
          return startOk && endOk;
        });
        if (matched) targetClassId = matched.classId;
      }

      const bucket = classAssessBucketMap.get(targetClassId);
      if (!bucket) continue;

      bucket.totalAssessments++;
      if (a.status === 'ACHIEVED' || a.status === 'OUTSTANDING') {
        bucket.passCount++;
      }
      if (a.goal_id) {
        bucket.assessedGoalIds.add(a.goal_id.toString());
      }
    }

    const assessmentByClassList = classes.map((cls) => {
      const cidKey = cls.class_id.toString();
      const bucket = classAssessBucketMap.get(cidKey);
      const classPlannedSet = plannedGoalsByClassMap.get(cidKey);
      const fallbackAgeSet = goalsByAgeGroupMap.get(cls.age_group);
      const plannedGoalsCount =
        classPlannedSet && classPlannedSet.size > 0
          ? classPlannedSet.size
          : fallbackAgeSet
            ? fallbackAgeSet.size
            : 0;
      const assessedGoalsCount = bucket ? bucket.assessedGoalIds.size : 0;
      const totalAssessments = bucket ? bucket.totalAssessments : 0;
      const passRate =
        totalAssessments > 0 ? Math.round((bucket.passCount / totalAssessments) * 100) : 0;
      const goalCoverageRate =
        plannedGoalsCount > 0
          ? Math.min(100, Math.round((assessedGoalsCount / plannedGoalsCount) * 100))
          : 0;

      return {
        classId: cidKey,
        publicId: cls.public_id,
        className: cls.name,
        ageGroup: cls.age_group,
        totalAssessments,
        assessedGoalsCount,
        plannedGoalsCount,
        goalCoverageRate,
        passRate,
      };
    });

    return {
      schoolYear: {
        id: schoolYear.school_year_id.toString(),
        name: schoolYear.name,
        startDate: schoolYear.start_date,
        endDate: schoolYear.end_date,
        status: schoolYear.status,
      },
      summary: {
        totalClasses: classes.length,
        totalStudents: totalStudentsAllSchool,
        totalFemaleStudents: totalFemaleAllSchool,
        totalMaleStudents: totalMaleAllSchool,
        femaleRate:
          totalStudentsAllSchool > 0
            ? Math.round((totalFemaleAllSchool / totalStudentsAllSchool) * 100)
            : 0,
        totalTeachers: totalTeachersCount,
        classesWithTeacher,
        planApprovalRate,
        approvedPlans,
        totalPlans,
        needSupportCount: childrenNeedingSupport.length,
        outstandingCount: childrenOutstanding.length,
      },
      monthlyStudentMatrix: {
        months: monthConfigs.map((m) => ({ month: m.month, label: m.label, year: m.year })),
        classes: matrixClasses,
        footer: {
          totalRow,
          increaseRow,
          decreaseRow,
        },
      },
      planStatistics: {
        totalPlans,
        approvedPlans,
        pendingPlans,
        rejectedPlans,
        draftPlans,
        approvalRate: planApprovalRate,
        byClass: plansByClass,
      },
      assessmentStatistics: {
        totalDailyAssessments,
        achievedCount: totalAchievedAssessments,
        outstandingCount: totalOutstandingAssessments,
        notAchievedCount: totalNotAchievedAssessments,
        byDomain: domainStats,
        byClass: assessmentByClassList,
      },
      attendanceStatistics: {
        schoolAttendanceRate,
        totalPresent: totalSchoolPresent,
        totalRecorded: totalSchoolRecorded,
        byClass: classAttendanceList,
      },
      childrenNeedingSupport,
      childrenOutstanding,
    };
  }

  /**
   * Lấy thống kê Chuyên cần theo lớp cho Toàn trường (View Class Attendance Statistics for Principal)
   */
  async getClassAttendanceOverview({ schoolYearId }) {
    const overview = await this.getSchoolOverview({ schoolYearId });
    return overview.attendanceStatistics || { schoolAttendanceRate: 100, byClass: [] };
  }

  /**
   * Lấy chi tiết Thống kê Đánh giá trẻ (View Child Assessment Statistics)
   */
  async getChildAssessmentStatistics({ schoolYearId, classId }) {
    const overview = await this.getSchoolOverview({ schoolYearId });
    if (!classId) {
      return overview.assessmentStatistics;
    }
    const filteredClass = (overview.assessmentStatistics?.byClass || []).find(
      (c) => String(c.classId) === String(classId) || c.publicId === String(classId),
    );
    return {
      class: filteredClass || null,
      summary: overview.assessmentStatistics,
    };
  }

  /**
   * Lấy thống kê Sĩ số học sinh 9 tháng (View Student Statistics)
   */
  async getStudentStatistics({ schoolYearId }) {
    const overview = await this.getSchoolOverview({ schoolYearId });
    return {
      schoolYear: overview.schoolYear,
      summary: overview.summary,
      monthlyStudentMatrix: overview.monthlyStudentMatrix,
    };
  }

  /**
   * Lấy thống kê Kế hoạch giáo dục (View Education Plan Statistics)
   */
  async getEducationPlanStatistics({ schoolYearId, classId }) {
    const overview = await this.getSchoolOverview({ schoolYearId });
    if (!classId) {
      return overview.planStatistics;
    }
    const filteredClass = (overview.planStatistics?.byClass || []).find(
      (c) => String(c.classId) === String(classId) || c.publicId === String(classId),
    );
    return {
      class: filteredClass || null,
      summary: overview.planStatistics,
    };
  }

  /**
   * Lấy danh sách trẻ cần hỗ trợ (View Children Needing Support)
   */
  async getChildrenNeedingSupport({ schoolYearId, classId }) {
    const overview = await this.getSchoolOverview({ schoolYearId });
    if (!classId) {
      return overview.childrenNeedingSupport;
    }
    return (overview.childrenNeedingSupport || []).filter(
      (c) => String(c.classId) === String(classId) || c.className === String(classId),
    );
  }

  /**
   * Lấy danh sách trẻ vượt trội (View Children with Outstanding Results)
   */
  async getChildrenWithOutstandingResults({ schoolYearId, classId }) {
    const overview = await this.getSchoolOverview({ schoolYearId });
    if (!classId) {
      return overview.childrenOutstanding;
    }
    return (overview.childrenOutstanding || []).filter(
      (c) => String(c.classId) === String(classId) || c.className === String(classId),
    );
  }
}

export const statisticsService = new StatisticsService();
export default statisticsService;
