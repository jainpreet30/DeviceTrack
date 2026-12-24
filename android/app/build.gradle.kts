plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "com.devicetrack"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.devicetrack"
        minSdk = 26
        // Kept at 28 on purpose: from 29 on, Android ignores apps that turn Wi-Fi on or off (see WifiSwitch).
        // Fine for an app that's installed directly; the Play Store would refuse it.
        //noinspection ExpiredTargetSdkVersion,OldTargetApi
        targetSdk = 28
        versionCode = 1
        versionName = "1.0"
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            // Internal tool: sign release builds with your own key (see README), or ship the debug build.
            signingConfig = signingConfigs.getByName("debug")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions {
        jvmTarget = "17"
    }
}
