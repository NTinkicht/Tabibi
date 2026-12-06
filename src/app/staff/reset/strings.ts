export type StaffResetLocale = 'ar' | 'fr';

export const staffResetStrings = {
  fr: {
    title: 'Nouveau mot de passe',
    newPassword: 'Nouveau mot de passe',
    passwordHint:
      'Au moins 12 caractères. Vous serez déconnecté de tous vos appareils.',
    submit: 'Enregistrer le mot de passe',
    submitting: 'Envoi en cours…',
    errorSummary: 'Impossible de continuer',
    invalidToken:
      'Ce lien n’est plus valable. Demandez un nouveau lien à l’équipe de support.',
    policy:
      'Mot de passe refusé : utilisez au moins 12 caractères et pas votre identifiant.',
    rateLimited: 'Trop de tentatives. Réessayez plus tard.',
    unavailable: 'Service indisponible. Réessayez dans un instant.',
    done: 'Votre mot de passe est changé. Connectez-vous avec le nouveau.',
    signIn: 'Se connecter',
    otherLanguage: 'العربية',
  },
  ar: {
    title: 'كلمة مرور جديدة',
    newPassword: 'كلمة المرور الجديدة',
    passwordHint: '12 حرفًا على الأقل. سيتم تسجيل خروجك من جميع أجهزتك.',
    submit: 'حفظ كلمة المرور',
    submitting: 'جارٍ الإرسال…',
    errorSummary: 'تعذّر المتابعة',
    invalidToken: 'هذا الرابط لم يعد صالحًا. اطلب رابطًا جديدًا من فريق الدعم.',
    policy: 'كلمة المرور مرفوضة: استخدم 12 حرفًا على الأقل وبدون معرّفك.',
    rateLimited: 'محاولات كثيرة. حاول لاحقًا.',
    unavailable: 'الخدمة غير متاحة. حاول بعد قليل.',
    done: 'تم تغيير كلمة المرور. سجّل الدخول بكلمة المرور الجديدة.',
    signIn: 'تسجيل الدخول',
    otherLanguage: 'Français',
  },
} as const;
