import org.gradle.api.file.RelativePath

plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.android)
    alias(libs.plugins.kotlin.compose)
    alias(libs.plugins.kotlin.serialization)
}

val webuiLocalesSourceDir = rootProject.file("../webui/src/i18n/locales")
val generatedWebuiLocalesDir = layout.buildDirectory.dir("generated/webui-locales")
val channelLocalesSourceDir = rootProject.file("../nanobot/channels")
val generatedChannelLocalesDir = layout.buildDirectory.dir("generated/channel-locales")

val syncWebuiLocales by tasks.registering(Sync::class) {
    from(webuiLocalesSourceDir) {
        include("*/common.json")
    }
    into(generatedWebuiLocalesDir.map { it.dir("webui_locales") })
}

val syncChannelLocales by tasks.registering(Sync::class) {
    from(channelLocalesSourceDir) {
        include("*/webui/locales/*.json")
        eachFile {
            val segs = relativePath.segments
            if (segs.size == 4) {
                relativePath = RelativePath(true, segs[0], segs[3])
            }
        }
        includeEmptyDirs = false
    }
    into(generatedChannelLocalesDir.map { it.dir("channel_locales") })
}

android {
    namespace = "ai.nanobot.android"
    compileSdk = 36

    sourceSets {
        getByName("main") {
            assets.srcDir(generatedWebuiLocalesDir)
            assets.srcDir(generatedChannelLocalesDir)
        }
    }

    defaultConfig {
        applicationId = "ai.nanobot.android"
        minSdk = 26
        targetSdk = 36
        versionCode = 1
        versionName = "0.5.1"

        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro",
            )
        }
    }

    buildFeatures {
        compose = true
        buildConfig = true
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_21
        targetCompatibility = JavaVersion.VERSION_21
    }

    kotlinOptions {
        jvmTarget = "21"
    }

    packaging {
        resources {
            excludes += "/META-INF/{AL2.0,LGPL2.1}"
        }
    }
}

tasks.named("preBuild") {
    dependsOn(syncWebuiLocales, syncChannelLocales)
}

dependencies {
    implementation(project(":core:protocol"))
    implementation(project(":core:model"))
    implementation(project(":core:gateway"))
    implementation(project(":core:design"))

    implementation(libs.androidx.core.ktx)
    implementation(libs.androidx.activity.compose)
    implementation(libs.androidx.lifecycle.runtime.ktx)
    implementation(libs.androidx.lifecycle.runtime.compose)
    implementation(libs.androidx.lifecycle.viewmodel.compose)
    implementation(libs.kotlinx.coroutines.android)

    implementation(libs.coil.compose)
    implementation(libs.coil.network.okhttp)

    implementation(libs.camerax.core)
    implementation(libs.camerax.camera2)
    implementation(libs.camerax.lifecycle)
    implementation(libs.camerax.view)
    implementation(libs.zxing.core)

    testImplementation(libs.junit)
    testImplementation(libs.kotlinx.coroutines.test)
}
