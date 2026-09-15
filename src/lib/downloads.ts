import { getApiUrl } from './api';
import { Capacitor } from '@capacitor/core';

export const APK_DOWNLOAD_PATH = '/downloads/reai-asistani-latest.apk';

export const getApkDownloadUrl = (): string =>
  `${getApiUrl(APK_DOWNLOAD_PATH)}?v=${Date.now()}`;

// APK fiziksel olarak public/downloads dizinine konulana kadar 404 hatasını önlemek için kapalıdır.
export const shouldShowApkDownload = (): boolean => false;
