import { curriculumService } from '../services/curriculum.service.js';

export const listThemeOverview = async (req, res) => {
  const result = await curriculumService.listThemeOverview(req.query);
  res.success(result);
};

export const getThemeSetDetail = async (req, res) => {
  const { year, ageGroup } = req.query;
  const result = await curriculumService.getThemeSetDetail({ year, ageGroup });
  res.success(result);
};

export const updateThemeSetStatus = async (req, res) => {
  const { year, ageGroup, status } = req.body;
  const result = await curriculumService.updateThemeSetStatus({ year, ageGroup, status });
  res.success(result);
};

export const updateThemeSetDetail = async (req, res) => {
  const { year, ageGroup, themes, knownThemeIds, theme, note } = req.body;
  const result = await curriculumService.updateThemeSetDetail({
    year,
    ageGroup,
    themes,
    knownThemeIds,
    theme,
    note,
  });
  res.success(result);
};

export const listGoalBanksOverview = async (req, res) => {
  const result = await curriculumService.listGoalBanksOverview(req.query);
  res.success(result);
};

export const getGoalBankDetail = async (req, res) => {
  const { year, ageGroup } = req.query;
  const result = await curriculumService.getGoalBankDetail({ year, ageGroup });
  res.success(result);
};

export const updateGoalBankStatus = async (req, res) => {
  const { year, ageGroup, status } = req.body;
  const result = await curriculumService.updateGoalBankStatus({ year, ageGroup, status });
  res.success(result);
};

export const getSingleGoalDetail = async (req, res) => {
  const { year, ageGroup, goalId } = req.query;
  const result = await curriculumService.getSingleGoalDetail({ year, ageGroup, goalId });
  res.success(result);
};

export const updateGoalContents = async (req, res) => {
  const { year, ageGroup, goalId, contents, updatedAt } = req.body;
  const result = await curriculumService.updateGoalContents({
    year,
    ageGroup,
    goalId,
    contents,
    updatedAt,
  });
  res.success(result);
};

export const createGoal = async (req, res) => {
  const { year, ageGroup, data } = req.body;
  const result = await curriculumService.createGoal({ year, ageGroup, data });
  res.status(201).success(result);
};

export const updateGoal = async (req, res) => {
  const { year, ageGroup, goalId, data, updatedAt } = req.body;
  const result = await curriculumService.updateGoal({ year, ageGroup, goalId, data, updatedAt });
  res.success(result);
};

export const deleteGoal = async (req, res) => {
  const { year, ageGroup, goalId, updatedAt } = req.body;
  const result = await curriculumService.deleteGoal({ year, ageGroup, goalId, updatedAt });
  res.success(result);
};

export const queryAiAssistant = async (req, res) => {
  const result = await curriculumService.queryAiAssistant(req.body);
  res.success(result);
};

export const exportEducationalFrameworkExcel = async (req, res) => {
  const { year, schoolYearId } = req.query;
  const buffer = await curriculumService.exportEducationalFrameworkExcel({ year, schoolYearId });
  const sanitizedYear = (year || '').replace(/[\u2013\u2014]/g, '-').replace(/[^\w.-]/g, '_');
  const safeFilename = `Khung_Chuong_Trinh_GDMN_${sanitizedYear ? `${sanitizedYear}_` : ''}${new Date().toISOString().slice(0, 10)}.xlsx`;
  res.setHeader(
    'Content-Type',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  );
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="${safeFilename}"; filename*=UTF-8''${encodeURIComponent(safeFilename)}`,
  );
  res.send(buffer);
};
