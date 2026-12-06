export type StaffPasswordLocale = 'ar' | 'fr';

export const staffPasswordStrings = {
  fr: {
    title: 'Changer mon mot de passe',
    currentPassword: 'Mot de passe actuel',
    newPassword: 'Nouveau mot de passe',
    passwordHint:
      'Au moins 12 caractères. Vos autres appareils seront déconnectés.',
    submit: 'Changer le mot de passe',
    submitting: 'Envoi en cours…',
    errorSummary: 'Impossible de continuer',
    wrongCurrent: 'Le mot de passe actuel est incorrect.',
    policy:
      'Mot de passe refusé : utilisez au moins 12 caractères et pas votre identifiant.',
    rateLimited: 'Trop de tentatives. Réessayez plus tard.',
    unavailable: 'Service indisponible. Réessayez dans un instant.',
    changed:
      'Votre mot de passe est changé. Vos autres appareils ont été déconnectés.',
    otherLanguage: 'العربية',
  },
  ar: {
    title: 'تغيير كلمة المرور',
    currentPassword: 'كلمة المرور الحالية',
    newPassword: 'كلمة المرور الجديدة',
    passwordHint: '12 حرفًا على الأقل. سيتم تسجيل خروج أجهزتك الأخرى.',
    submit: 'تغيير كلمة المرور',
    submitting: 'جارٍ الإرسال…',
    errorSummary: 'تعذّر المتابعة',
    wrongCurrent: 'كلمة المرور الحالية غير صحيحة.',
    policy: 'كلمة المرور مرفوضة: استخدم 12 حرفًا على الأقل وبدون معرّفك.',
    rateLimited: 'محاولات كثيرة. حاول لاحقًا.',
    unavailable: 'الخدمة غير متاحة. حاول بعد قليل.',
    changed: 'تم تغيير كلمة المرور. تم تسجيل خروج أجهزتك الأخرى.',
    otherLanguage: 'Français',
  },
} as const;
