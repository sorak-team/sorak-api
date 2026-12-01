import jwt from 'jsonwebtoken';
import { authService } from '../services/auth.service.js';
import { env } from '../config/env.js';

const REFRESH_COOKIE_NAME = 'sorak_refresh';
const COOKIE_MAX_AGE = 7 * 24 * 60 * 60 * 1000; // 7 days

const getCookieOptions = () => ({
  httpOnly: true,
  secure: env.isProd,
  sameSite: 'lax',
  maxAge: COOKIE_MAX_AGE,
});

export const isMobileClient = (req) => {
  const platform = String(
    req.headers['x-client-platform'] ||
      req.headers['x-platform'] ||
      req.headers['x-client'] ||
      req.query?.platform ||
      '',
  )
    .toLowerCase()
    .trim();
  return ['android', 'ios', 'mobile', 'react-native', 'flutter'].includes(platform);
};

export const login = async (req, res) => {
  const { username, identifier, password, role } = req.body;
  const loginUsername = (username || identifier || '').trim();
  const deviceInfo = req.headers['user-agent'];
  const ipAddress = req.ip || req.socket.remoteAddress;
  const isMobile = isMobileClient(req);

  // Check if caller is authenticated user linking a child account
  let verifiedLinkingChild = false;
  if (req.headers.authorization?.startsWith('Bearer ')) {
    try {
      const token = req.headers.authorization.split(' ')[1];
      const decoded = jwt.verify(token, env.jwt.accessSecret);
      if (
        decoded &&
        (decoded.role === 'PARENT_PH' ||
          decoded.role === 'ADMIN_BGH' ||
          decoded.role === 'PRINCIPAL_BGH')
      ) {
        verifiedLinkingChild = true;
      }
    } catch {
      // ignore invalid token
    }
  }

  const result = await authService.login({
    username: loginUsername,
    identifier: loginUsername,
    password,
    role,
    deviceInfo,
    ipAddress,
    isMobile,
    isLinkingChild: verifiedLinkingChild,
  });

  // If account has 2FA enabled, return tempToken and masked email for OTP challenge
  if (result.requires2FA) {
    return res.success({
      requires2FA: true,
      tempToken: result.tempToken,
      emailMasked: result.emailMasked,
      message: result.message,
    });
  }

  // Set refresh token in secure httpOnly cookie (for web browsers)
  res.cookie(REFRESH_COOKIE_NAME, result.refreshToken, getCookieOptions());

  const responseData = {
    user: result.user,
    accessToken: result.accessToken,
  };

  if (isMobile) {
    responseData.refreshToken = result.refreshToken;
    responseData.accessExpiresAt = result.accessExpiresAt;
    responseData.sessionId = result.sessionId;
  }

  res.success(responseData);
};

export const verify2FA = async (req, res) => {
  const { tempToken, otp } = req.body;
  const deviceInfo = req.headers['user-agent'];
  const ipAddress = req.ip || req.socket.remoteAddress;
  const isMobile = isMobileClient(req);

  const result = await authService.verify2FALogin({
    tempToken,
    otp,
    deviceInfo,
    ipAddress,
  });

  res.cookie(REFRESH_COOKIE_NAME, result.refreshToken, getCookieOptions());

  const responseData = {
    user: result.user,
    accessToken: result.accessToken,
  };

  if (isMobile) {
    responseData.refreshToken = result.refreshToken;
    responseData.accessExpiresAt = result.accessExpiresAt;
    responseData.sessionId = result.sessionId;
  }

  res.success(responseData);
};

export const requestEnable2FA = async (req, res) => {
  const result = await authService.requestEnable2FA(req.user.sub);
  res.success(result);
};

export const confirmEnable2FA = async (req, res) => {
  const { otp } = req.body;
  const result = await authService.confirmEnable2FA({
    publicId: req.user.sub,
    otp,
  });
  res.success(result);
};

export const disable2FA = async (req, res) => {
  const { password } = req.body;
  const result = await authService.disable2FA({
    publicId: req.user.sub,
    password,
  });
  res.success(result);
};

export const changePassword = async (req, res) => {
  const { currentPassword, newPassword } = req.body;
  const result = await authService.changePassword({
    publicId: req.user.sub,
    currentPassword,
    newPassword,
  });
  res.success(result);
};

export const forgotPassword = async (req, res) => {
  const { identifier, email } = req.body;
  const result = await authService.forgotPassword({ identifier, email });
  res.success(result);
};

export const verifyOtp = async (req, res) => {
  const { email, otp } = req.body;
  const result = await authService.verifyOtp({ email, otp });
  res.success(result);
};

export const resetPassword = async (req, res) => {
  const { email, resetToken, password } = req.body;
  const result = await authService.resetPassword({ email, resetToken, password });
  res.success(result);
};

export const refreshToken = async (req, res) => {
  const rawToken = req.cookies?.[REFRESH_COOKIE_NAME] || req.body?.refreshToken;
  const deviceInfo = req.headers['user-agent'];
  const ipAddress = req.ip || req.socket.remoteAddress;
  const isMobile = isMobileClient(req);

  const result = await authService.refreshToken({
    rawToken,
    deviceInfo,
    ipAddress,
  });

  // Update rotated refresh token in cookie
  res.cookie(REFRESH_COOKIE_NAME, result.refreshToken, getCookieOptions());

  const responseData = {
    accessToken: result.accessToken,
  };

  if (isMobile) {
    responseData.refreshToken = result.refreshToken;
    responseData.accessExpiresAt = result.accessExpiresAt;
    responseData.sessionId = result.sessionId;
  }

  res.success(responseData);
};

export const logout = async (req, res) => {
  const rawToken = req.cookies?.[REFRESH_COOKIE_NAME] || req.body?.refreshToken;

  const result = await authService.logout({ rawToken });

  // Clear cookie on client
  res.clearCookie(REFRESH_COOKIE_NAME, {
    httpOnly: true,
    secure: env.isProd,
    sameSite: 'lax',
  });

  res.success(result);
};

export const getMe = async (req, res) => {
  const result = await authService.getMe(req.user.sub);
  res.success(result);
};

export const getSessions = async (req, res) => {
  const currentRawToken = req.cookies?.[REFRESH_COOKIE_NAME] || req.body?.refreshToken;
  const result = await authService.getSessions(req.user.sub, currentRawToken);
  res.success(result);
};

export const revokeSession = async (req, res) => {
  const { sessionId } = req.params;
  const result = await authService.revokeSession(req.user.sub, sessionId);
  res.success(result);
};

export const revokeOtherSessions = async (req, res) => {
  const currentRawToken = req.cookies?.[REFRESH_COOKIE_NAME] || req.body?.refreshToken;
  const result = await authService.revokeOtherSessions(req.user.sub, currentRawToken);
  res.success(result);
};

export const revokeAllSessions = async (req, res) => {
  const result = await authService.revokeAllSessions(req.user.sub);
  res.clearCookie(REFRESH_COOKIE_NAME, {
    httpOnly: true,
    secure: env.isProd,
    sameSite: 'lax',
  });
  res.clearCookie('sorak_access', {
    httpOnly: true,
    secure: env.isProd,
    sameSite: 'lax',
  });
  res.success(result);
};
