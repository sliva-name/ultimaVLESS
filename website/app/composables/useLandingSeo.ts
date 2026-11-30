import { faq, features, seo, siteLinks } from '~/data/landing';

export const useLandingSeo = () => {
  const config = useRuntimeConfig();
  const siteUrl = config.public.siteUrl.replace(/\/$/, '');
  const pageUrl = `${siteUrl}/`;
  // PNG, not SVG: Telegram, VK and X do not show SVG previews.
  const ogImage = `${siteUrl}/og.png`;
  const ogImageAlt =
    'UltimaVLESS — бесплатный VPN-клиент на Xray для Windows, macOS, Linux и Android';

  if (import.meta.server) {
    useSeoMeta({
      title: seo.title,
      ogTitle: seo.title,
      description: seo.description,
      ogDescription: seo.description,
      keywords: seo.keywords.join(', '),
      robots: 'index, follow, max-image-preview:large',
      author: 'UltimaVPN',
      ogType: 'website',
      ogUrl: pageUrl,
      ogSiteName: 'UltimaVLESS',
      ogLocale: 'ru_RU',
      ogImage,
      ogImageType: 'image/png',
      ogImageWidth: 1200,
      ogImageHeight: 630,
      ogImageAlt,
      twitterCard: 'summary_large_image',
      twitterTitle: seo.title,
      twitterDescription: seo.description,
      twitterImage: ogImage,
      twitterImageAlt: ogImageAlt,
    });

    useHead({
      link: [{ rel: 'canonical', href: pageUrl }],
      script: [
        {
          type: 'application/ld+json',
          innerHTML: JSON.stringify([
            {
              '@context': 'https://schema.org',
              '@type': 'SoftwareApplication',
              name: 'UltimaVLESS',
              applicationCategory: 'SecurityApplication',
              operatingSystem: 'Windows, macOS, Linux, Android',
              description: seo.description,
              offers: {
                '@type': 'Offer',
                price: '0',
                priceCurrency: 'USD',
              },
              downloadUrl: siteLinks.download,
              codeRepository: siteLinks.repository,
              license: `${siteLinks.repository}/blob/main/LICENSE`,
              featureList: features.map((feature) => feature.title),
            },
            {
              '@context': 'https://schema.org',
              '@type': 'FAQPage',
              mainEntity: faq.map((item) => ({
                '@type': 'Question',
                name: item.question,
                acceptedAnswer: {
                  '@type': 'Answer',
                  text: item.answer,
                },
              })),
            },
          ]),
        },
      ],
    });
  }
};
